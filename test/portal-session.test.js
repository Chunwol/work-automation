const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const path = require('node:path');
const request = require('supertest');
const { createApp } = require('../src/app');
const { PortalSessionPool } = require('../src/automation/session-pool');
const { PortalHttpClient } = require('../src/automation/portal-http-client');
const { verifyPortalCredentials } = require('../src/automation/portal');

const expired = () => Object.assign(new Error('Expired'), { code: 'PORTAL_AUTH_EXPIRED' });
const options = { portalId: 'fake', portalPassword: 'not-real' };

function fixture(overrides = {}) {
    const clients = [];
    const clientFactory = () => {
        const client = {
            identity: null, logins: 0, refreshes: 0, closes: 0, refreshError: null,
            async login() { this.logins++; this.identity = { studentNo: 'test', name: 'Test' }; },
            async refreshSession() { this.refreshes++; if (this.refreshError) throw this.refreshError; },
            async close() { this.closes++; this.identity = null; }
        };
        clients.push(client);
        return client;
    };
    return { clients, clientFactory, pool: new PortalSessionPool({ clientFactory, ...overrides }) };
}

test('valid sessions reuse authentication and expired sessions reauthenticate before any operation', async () => {
    const { pool, clients } = fixture();
    const operation = client => client.identity.studentNo;
    assert.equal(await pool.use('1:v1', options, operation), 'test');
    assert.equal(await pool.use('1:v1', options, operation), 'test');
    assert.equal(clients.length, 1);
    assert.equal(clients[0].logins, 1);
    assert.equal(clients[0].refreshes, 1);
    assert.equal(clients[0].closes, 0);
    clients[0].refreshError = expired();
    assert.equal(await pool.use('1:v1', options, operation), 'test');
    assert.equal(clients.length, 2);
    assert.equal(clients[0].closes, 1);
    assert.equal(clients[1].logins, 1);
    await pool.close();
});

test('only read-only authentication failures retry once; writes and unknown errors never replay', async () => {
    for (const readOnly of [true, false]) {
        const { pool, clients } = fixture();
        let operations = 0;
        await assert.rejects(pool.use('1:v1', options, () => { operations++; throw expired(); }, { readOnly }), /Expired/);
        assert.equal(operations, readOnly ? 2 : 1);
        assert.equal(clients.length, readOnly ? 2 : 1);
        assert.equal(pool.entries.size, 0);
        assert.ok(clients.every(client => client.closes === 1));
        await pool.close();
    }
    const { pool, clients } = fixture();
    await pool.use('1:v1', options, () => {});
    clients[0].refreshError = new Error('Schema changed');
    await assert.rejects(pool.use('1:v1', options, () => assert.fail('must not execute'), { readOnly: true }), /Schema changed/);
    assert.equal(clients.length, 1);
    await pool.close();
});

test('sessions are account/credential scoped, bounded in memory, expire, and exclude concurrent leases', async () => {
    let now = 0;
    const { pool, clients } = fixture({ now: () => now, idleTtlMs: 100, maxAgeMs: 500, maxEntries: 2 });
    await pool.use('1:v1', options, () => {});
    await pool.use('11:v1', options, () => {});
    await pool.invalidateUser(1);
    assert.equal(pool.entries.has('1:v1'), false);
    assert.equal(pool.entries.has('11:v1'), true);
    now = 101;
    await pool.prune();
    assert.equal(pool.entries.size, 0);
    assert.ok(clients.every(client => client.closes === 1));
    await pool.use('1:v2', options, () => {});
    let release;
    let started;
    const entered = new Promise(resolve => { started = resolve; });
    const held = pool.use('1:v2', options, async () => { started(); await new Promise(resolve => { release = resolve; }); });
    await entered;
    await assert.rejects(pool.use('1:v2', options, () => {}), /진행 중/);
    await pool.invalidateUser(1);
    assert.equal(clients.at(-1).closes, 0);
    release();
    await held;
    assert.equal(clients.at(-1).closes, 1);
    await pool.close();
});

test('session refresh checks identity and permissions without the portal login endpoint', async () => {
    const requests = [];
    let studentNo = 'self';
    const client = new PortalHttpClient({ fetchImpl: async (url, init) => {
        const command = JSON.parse(init.body).param.strCommand[0];
        requests.push(command);
        const body = command === 'Resettime' ? { dmMain: {} }
            : command === 'MenuAuth' ? { dmMain: { strParentKeyValue9: 'fresh-parent' } }
            : command === 'Onload' ? { systemInfo: [{ PGUSER_MEMBER_NO: studentNo, PGUSER_NM: 'Self' }] }
                : { listSchoCd: [], listWorkDeptCd: [], systemInfo: [{ PGAUTH_UPD_POSB_YN: 'N' }] };
        return new Response(JSON.stringify(body));
    } });
    client.identity = { studentNo, name: 'Self', canUpdate: 'Y' };
    await client.refreshSession();
    assert.deepEqual(requests, ['Resettime', 'MenuAuth', 'Onload', 'OnLoad']);
    assert.equal(client.identity.canUpdate, 'N');
    assert.equal(client.parentKey, 'fresh-parent');
    studentNo = 'other';
    await assert.rejects(client.refreshSession(), /학생 정보가 바뀌어/);
    await client.close();
});

test('explicit authentication signals differ from business rejection and credential verification never uses the pool', async () => {
    for (const response of [new Response('', { status: 401 }), new Response('<form id="loginFrm"></form>'),
        new Response(JSON.stringify({ dmMain: { strMessage: '세션이 만료되었습니다.' } }))]) {
        const client = new PortalHttpClient({ fetchImpl: async () => response });
        await assert.rejects(client.command('OnLoad'), { code: 'PORTAL_AUTH_EXPIRED' });
    }
    const business = new PortalHttpClient({ fetchImpl: async () => new Response(JSON.stringify({ dmMain: { errMessage: 'denied' } })) });
    await assert.rejects(business.command('OnLoad'), error => error.code !== 'PORTAL_AUTH_EXPIRED');
    const { clientFactory, clients } = fixture();
    await verifyPortalCredentials({ ...options, clientFactory, sessionKey: '1:v1', sessionPool: { use: () => assert.fail('credential verification must be fresh') } });
    assert.equal(clients[0].logins, 1);
    assert.equal(clients[0].closes, 1);
});

test('a refused login is reported as a login failure, not as an expired session', async () => {
    const form = '<form id="loginFrm"><input name="user_id" value=""><input name="user_password" value=""></form>';
    const requests = [];
    const client = new PortalHttpClient({ fetchImpl: async (url, init) => {
        const { pathname } = new URL(url);
        requests.push(`${init.method || 'GET'} ${pathname}`);
        if (pathname === '/login_real.jsp') return new Response(form);
        // A refused password lands back on the login page, which itself links to a password change.
        if (pathname === '/proc/Login.do') return new Response(`<html>${form} 아이디 찾기 / 비밀번호 변경</html>`);
        // The portal answers a refused login with its own session message on the next command.
        return new Response(JSON.stringify({ dmMain: { errMessage: '로그인 세션이 종료되었습니다.' } }));
    } });
    await assert.rejects(client.login('id', 'wrong-password'), (error) => error.code === 'PORTAL_LOGIN_FAILED'
        && /아이디·비밀번호/.test(error.message) && !/세션이 만료/.test(error.message)
        // The trail says which portal step refused, without carrying any submitted value.
        && error.portalSteps.some((step) => step.includes('POST https://portal.dongyang.ac.kr/proc/Login.do → 200'))
        && error.portalSteps.at(-1) === 'MenuAuth → 세션 오류 응답'
        && !JSON.stringify(error.portalSteps).includes('wrong-password'));
    assert.ok(requests.includes('POST /proc/Login.do'));
    assert.ok(!/wrong-password/.test(JSON.stringify(requests)));
    await client.close();
});

test('a blocking portal screen after login is named, not reported as an expired session', async () => {
    const form = '<form id="loginFrm"><input name="user_id" value=""><input name="user_password" value=""></form>';
    const client = new PortalHttpClient({ fetchImpl: async (url, init) => {
        const { pathname } = new URL(url);
        if (pathname === '/login_real.jsp') return new Response(form);
        // No login form on this page, and it demands a password change: an interstitial, not a refusal.
        if (pathname === '/proc/Login.do') return new Response('<html><body>비밀번호 변경 안내 · 사용기간이 만료되었습니다</body></html>');
        return new Response(JSON.stringify({ dmMain: { errMessage: '로그인 세션이 종료되었습니다.' } }));
    } });
    await assert.rejects(client.login('id', 'right-password'), (error) => error.code === 'PORTAL_LOGIN_BLOCKED'
        && /비밀번호 변경을 요구/.test(error.message) && /브라우저로/.test(error.message)
        && !/세션이 만료/.test(error.message));
    await client.close();
});

test('SSO auto-submit hands the token to DMIS before menu authentication', async () => {
    const paths = [];
    const client = new PortalHttpClient({ fetchImpl: async (url, init) => {
        const { pathname } = new URL(url);
        paths.push(`${init.method} ${pathname}`);
        if (pathname === '/login_real.jsp') return new Response('<form id="loginFrm"><input name="user_id"><input name="user_password"></form>');
        if (pathname === '/proc/Login.do') return new Response('', { status: 302, headers: { location: 'https://sso.dongyang.ac.kr/svc/tk/AuthFederate.do' } });
        if (pathname === '/svc/tk/AuthFederate.do') return new Response('<form method="post" action="https://dmis.dongyang.ac.kr/exsignon/sso/sso_identify.jsp"><input type="hidden" name="RelayState" value="/"><input type="hidden" name="t" value="test-token"></form><script>document.forms[0].submit();</script>');
        if (pathname === '/exsignon/sso/sso_identify.jsp') {
            assert.equal(init.body, 'RelayState=%2F&t=test-token');
            return new Response('', { status: 302, headers: { location: 'https://dmis.dongyang.ac.kr/' } });
        }
        if (pathname === '/') return new Response('<script>location.href="/exsignon/sso/sso_index.jsp"</script>');
        if (pathname === '/exsignon/sso/sso_index.jsp') return new Response('ok');
        const command = JSON.parse(init.body).param.strCommand[0];
        const body = command === 'MenuAuth' ? { dmMain: { strParentKeyValue9: 'parent' } }
            : command === 'Onload' ? { systemInfo: [{ PGUSER_MEMBER_NO: 'self', PGUSER_NM: 'Self' }] }
                : { listSchoCd: [], listWorkDeptCd: [], systemInfo: [{ PGAUTH_UPD_POSB_YN: 'Y' }] };
        return new Response(JSON.stringify(body));
    } });
    await client.login('id', 'password');
    assert.ok(paths.indexOf('POST /exsignon/sso/sso_identify.jsp') < paths.indexOf('POST /sys.Main.do'));
    assert.equal(client.identity.canUpdate, 'Y');
    await client.close();
});

test('password expiry reminder page with official postpone button skips to DMIS SSO', async () => {
    const paths = [];
    let skipBody = null;
    const client = new PortalHttpClient({ fetchImpl: async (url, init) => {
        const parsed = new URL(url);
        paths.push(`${init.method} ${parsed.pathname}`);
        if (parsed.pathname === '/login_real.jsp') return new Response('<form id="loginFrm"><input name="user_id"><input name="user_password"></form>');
        if (parsed.pathname === '/proc/Login.do') return new Response('<script>location.href="/eXPortal/dtis/pwExpirePage/ptlPg022.jsp";</script>');
        if (parsed.pathname === '/eXPortal/dtis/pwExpirePage/ptlPg022.jsp') {
            return new Response('<html><body><form id="ptlPg022Form" name="ptlPg022Form"><input type="password" name="pw" value=""><input type="password" name="pwNew" value=""><input type="password" name="pwNew2" value=""></form><a href="javascript:doPwChangeNext();" class="btn_cancel2">다음에 변경하기</a></body></html>');
        }
        if (parsed.pathname === '/dtis/process.PtlPg022.do') {
            assert.equal(parsed.searchParams.get('mode'), 'next');
            assert.equal(init.headers['X-Requested-With'], 'XMLHttpRequest');
            skipBody = init.body;
            return new Response(JSON.stringify({ errorCode: 'success', returnUrl: '/main.jsp' }));
        }
        if (parsed.pathname === '/main.jsp') return new Response('<html><body>portal home</body></html>');
        if (parsed.origin === 'https://dmis.dongyang.ac.kr' && parsed.pathname === '/') {
            return new Response('<script>document.location = "/exsignon/sso/sso_index.jsp?RelayState=/sys.logintmtsso.doj";</script>');
        }
        if (parsed.pathname === '/exsignon/sso/sso_index.jsp') {
            return new Response('', { status: 302, headers: { location: 'https://sso.dongyang.ac.kr/svc/tk/Auth.do?id=DMIS' } });
        }
        if (parsed.pathname === '/svc/tk/Auth.do') {
            return new Response('<form method="post" action="https://dmis.dongyang.ac.kr/exsignon/sso/sso_identify.jsp"><input type="hidden" name="RelayState" value="/"><input type="hidden" name="t" value="after-skip-token"></form><script>document.forms[0].submit();</script>');
        }
        if (parsed.pathname === '/exsignon/sso/sso_identify.jsp') {
            assert.equal(init.body, 'RelayState=%2F&t=after-skip-token');
            return new Response('', { status: 302, headers: { location: 'https://dmis.dongyang.ac.kr/sys.logintmtsso.doj' } });
        }
        if (parsed.pathname === '/sys.logintmtsso.doj') return new Response('<html>ok</html>');
        const command = JSON.parse(init.body).param.strCommand[0];
        const body = command === 'MenuAuth' ? { dmMain: { strParentKeyValue9: 'parent' } }
            : command === 'Onload' ? { systemInfo: [{ PGUSER_MEMBER_NO: 'self', PGUSER_NM: 'Self' }] }
                : { listSchoCd: [], listWorkDeptCd: [], systemInfo: [{ PGAUTH_UPD_POSB_YN: 'Y' }] };
        return new Response(JSON.stringify(body));
    } });
    await client.login('id', 'password');
    assert.equal(skipBody, 'pw=&pwNew=&pwNew2=');
    assert.ok(paths.includes('POST /dtis/process.PtlPg022.do'));
    assert.ok(paths.indexOf('POST /dtis/process.PtlPg022.do') < paths.indexOf('POST /exsignon/sso/sso_identify.jsp'));
    assert.ok(paths.indexOf('POST /exsignon/sso/sso_identify.jsp') < paths.indexOf('POST /sys.Main.do'));
    assert.equal(client.identity.canUpdate, 'Y');
    await client.close();
});

test('password expiry page without postpone button remains blocked as PORTAL_LOGIN_BLOCKED', async () => {
    const client = new PortalHttpClient({ fetchImpl: async (url) => {
        const { pathname } = new URL(url);
        if (pathname === '/login_real.jsp') return new Response('<form id="loginFrm"><input name="user_id"><input name="user_password"></form>');
        if (pathname === '/proc/Login.do') return new Response('', { status: 302, headers: { location: 'https://portal.dongyang.ac.kr/eXPortal/dtis/pwExpirePage/ptlPg022.jsp' } });
        if (pathname === '/eXPortal/dtis/pwExpirePage/ptlPg022.jsp') {
            return new Response('<html><body>비밀번호 변경 안내<form name="ptlPg022Form"><input type="password" name="pw"></form></body></html>');
        }
        return new Response(JSON.stringify({ dmMain: { errMessage: '로그인 세션이 종료되었습니다.' } }));
    } });
    await assert.rejects(client.login('id', 'right-password'), error => error.code === 'PORTAL_LOGIN_BLOCKED'
        && /비밀번호 변경을 요구/.test(error.message));
    await client.close();
});

test('SSO Auth.do failure response does not fail with missing token error and rejected commands log sanitized reason', async () => {
    const client = new PortalHttpClient({ fetchImpl: async (url) => {
        const { pathname } = new URL(url);
        if (pathname === '/login_real.jsp') return new Response('<form id="loginFrm"><input name="user_id"><input name="user_password"></form>');
        if (pathname === '/proc/Login.do') return new Response('', { status: 302, headers: { location: 'https://sso.dongyang.ac.kr/svc/tk/Auth.do' } });
        if (pathname === '/svc/tk/Auth.do') {
            return new Response('<form id="redirectPostForm" action="https://dmis.dongyang.ac.kr/exsignon/sso/sso_identify.jsp" method="post"><input type="hidden" name="failureCause" value="unauthorized"><input type="hidden" name="status" value="failure"></form><script>document.getElementById("redirectPostForm").submit();</script>');
        }
        return new Response(JSON.stringify({ dmMain: { errMessage: '로그인 세션이 종료되었습니다.' } }));
    } });
    await assert.rejects(client.login('id', 'wrong-password'), error => error.code === 'PORTAL_LOGIN_FAILED'
        && error.portalSteps.includes('SSO → failure'));
    await client.close();

    const rejected = new PortalHttpClient({ fetchImpl: async () => new Response(JSON.stringify({ dmMain: { errMessage: '권한이 없습니다 202612345' } })) });
    await assert.rejects(rejected.json('/sys.Main.do', { param: { strCommand: ['MenuAuth'] } }, 'MenuAuth'), error => {
        assert.match(error.message, /MenuAuth 요청을 포털이 거절/);
        return true;
    });
    assert.equal(rejected.steps.at(-1), 'MenuAuth → 거절: 권한이 없습니다 ***');
    await rejected.close();
});

test('an expired session restarts a run that sent no write, but never one that already saved', async () => {
    for (const portalWrites of [0, undefined]) {
        const { pool, clients } = fixture();
        let attempts = 0;
        const run = () => {
            attempts += 1;
            if (attempts === 1) throw Object.assign(expired(), { portalWrites });
            return 'saved';
        };
        if (portalWrites === 0) {
            assert.equal(await pool.use('1:v1', options, run, { readOnly: false }), 'saved');
            assert.equal(attempts, 2);
            assert.equal(clients.length, 2);
            assert.equal(clients[1].logins, 1);
        } else {
            await assert.rejects(pool.use('1:v1', options, run, { readOnly: false }), /Expired/);
            assert.equal(attempts, 1);
            assert.equal(clients.length, 1);
        }
        await pool.close();
    }
});

test('web query jobs reuse the pooled session and app logout invalidates it', async t => {
    const { clientFactory, clients } = fixture();
    const runtime = createApp({ databasePath: ':memory:', masterKey: crypto.randomBytes(32), publicDir: path.resolve(__dirname, '../public'),
        cookieSecure: false, trustProxy: false, sessionTtlMs: 3600000, automationConcurrency: 1, nodeEnv: 'test' }, {
        calendar: async () => ({ holidays: [], error: null }), verifyPortalCredentials: async () => true,
        portalClientFactory: () => Object.assign(clientFactory(), { requestKey: () => ({}), command: async () => ({ listStdno: [] }) })
    });
    t.after(async () => { await runtime.portalSessions.close(); runtime.db.close(); });
    const agent = request.agent(runtime.app);
    let response = await agent.post('/api/setup').send({ username: 'session-owner', displayName: 'Test', password: 'synthetic-password' });
    let csrf = response.body.csrfToken;
    await agent.put('/api/portal-credentials').set('X-CSRF-Token', csrf).send({ portalId: 'fake', portalPassword: 'fake' });
    const query = async () => {
        const response = await agent.post('/api/jobs').set('X-CSRF-Token', csrf).send({ type: 'query', year: 2026, month: 9 });
        assert.equal(response.status, 202);
        for (let i = 0; i < 100; i++) {
            const job = (await agent.get(`/api/jobs/${response.body.job.id}`)).body.job;
            if (job.status === 'succeeded') return job;
            assert.notEqual(job.status, 'failed');
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        assert.fail('query did not finish');
    };
    await query();
    const reused = await query();
    assert.equal(clients.length, 1);
    assert.equal(clients[0].logins, 1);
    assert.equal(clients[0].refreshes, 1);
    assert.ok(reused.logs.some(log => log.message.includes('재사용')));
    assert.equal((await agent.post('/api/logout').set('X-CSRF-Token', csrf)).status, 204);
    assert.equal(runtime.portalSessions.entries.size, 0);
    assert.equal(clients[0].closes, 1);
    response = await agent.post('/api/login').send({ username: 'session-owner', password: 'synthetic-password' });
    csrf = response.body.csrfToken;
    await query();
    assert.equal(clients.length, 2);
    assert.equal(clients[1].logins, 1);
});
