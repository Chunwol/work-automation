const { CookieJar } = require('tough-cookie');
const cheerio = require('cheerio');

const PORTAL_ORIGIN = 'https://portal.dongyang.ac.kr';
const LOGIN_URL = `${PORTAL_ORIGIN}/login_real.jsp?targetId=DMIS&RelayState=/`;
const PW_EXPIRE_PATH = '/eXPortal/dtis/pwExpirePage/ptlPg022.jsp';
const PW_EXPIRE_NEXT_URL = `${PORTAL_ORIGIN}/dtis/process.PtlPg022.do?mode=next`;
const DMIS_ORIGIN = 'https://dmis.dongyang.ac.kr';
const SSO_ORIGIN = 'https://sso.dongyang.ac.kr';
const ALLOWED_ORIGINS = new Set([PORTAL_ORIGIN, SSO_ORIGIN, DMIS_ORIGIN]);

function sessionExpired() {
    const error = new Error('포털 로그인 세션이 만료되었습니다.');
    error.code = 'PORTAL_AUTH_EXPIRED';
    return error;
}

function loginFailed() {
    const error = new Error('학교 포털 로그인에 실패했습니다. 아이디·비밀번호, 포털의 비밀번호 변경 요구나 계정 잠금 여부를 확인해주세요.');
    error.code = 'PORTAL_LOGIN_FAILED';
    return error;
}

// Screens the portal puts in front of SSO. The app cannot pass them; a person must,
// once, in a browser. Checked only after the login already failed.
const INTERSTITIALS = [
    [/비밀번호를?\s*변경|비밀번호\s*변경\s*(안내|기간|주기)|사용기간.*만료/, '포털이 비밀번호 변경을 요구하고 있습니다'],
    [/약관.*동의|개인정보.*(수집|이용).*동의/, '포털이 약관·개인정보 동의를 요구하고 있습니다'],
    [/본인\s*인증|휴대폰\s*인증|휴대전화\s*인증/, '포털이 본인·휴대폰 인증을 요구하고 있습니다'],
    [/계정.*(잠금|잠겼|정지)|로그인.*(제한|차단)|비밀번호.*[0-9]+회.*오류/, '포털이 계정 잠금 또는 로그인 제한을 안내하고 있습니다']
];

function landingRefusal(landing) {
    const text = String(landing?.text || '');
    // The login page itself links to a password-change page, so a page that still carries
    // the login form means the account was refused, not that a screen is blocking SSO.
    if (text && !/id=["']loginFrm["']|name=["']loginFrm["']/.test(text)) {
        const blocked = INTERSTITIALS.find(([pattern]) => pattern.test(text));
        if (blocked) {
            const error = new Error(`${blocked[1]}. 브라우저로 학교 포털에 직접 로그인해 그 화면을 먼저 처리한 뒤 다시 시도해주세요.`);
            error.code = 'PORTAL_LOGIN_BLOCKED';
            return error;
        }
    }
    return loginFailed();
}

function checkedUrl(value, base) {
    const url = new URL(value, base);
    if (!ALLOWED_ORIGINS.has(url.origin) || url.username || url.password) {
        throw new Error('허용되지 않은 포털 이동 주소입니다.');
    }
    return url.href;
}

function nextHtmlLocation(html, base) {
    const $ = cheerio.load(html);
    const refresh = $('meta[http-equiv]').filter((_, el) => String($(el).attr('http-equiv')).toLowerCase() === 'refresh').attr('content');
    const metaUrl = refresh?.match(/url\s*=\s*(.+)$/i)?.[1]?.replace(/^["']|["']$/g, '');
    if (metaUrl) return checkedUrl(metaUrl, base);
    for (const script of $('script:not([src])').toArray()) {
        const source = $(script).html() || '';
        const match = source.match(/(?:window\.|document\.|top\.|self\.)?location(?:\.href)?\s*=\s*["']([^"']+)["']/)
            || source.match(/(?:window\.|document\.|top\.|self\.)?location\.(?:replace|assign)\(\s*["']([^"']+)["']/);
        if (match) return checkedUrl(match[1].replaceAll('\\/', '/').replaceAll('&amp;', '&'), base);
    }
    return null;
}

function requireArray(body, key, command) {
    if (!Array.isArray(body?.[key])) throw new Error(`${command} 응답의 ${key} 형식이 변경되었거나 조회가 거절되었습니다.`);
    return body[key];
}

function collectHiddenFormFields($, form, invalidFieldMessage) {
    const fields = new URLSearchParams();
    for (const input of form.find('input[name]').toArray()) {
        if (String($(input).attr('type') || 'hidden').toLowerCase() !== 'hidden') {
            throw new Error(invalidFieldMessage);
        }
        fields.append($(input).attr('name'), $(input).attr('value') || '');
    }
    return fields;
}

function findAutoSubmitForm($, baseUrl, predicate) {
    if (!/\.submit\s*\(/.test($('script:not([src])').text())) return null;
    const form = $('form').filter((_, element) => {
        if (String($(element).attr('method') || '').toUpperCase() !== 'POST') return false;
        try {
            return predicate(new URL($(element).attr('action') || '', baseUrl));
        } catch { return false; }
    }).first();
    return form.length ? form : null;
}

class PortalHttpClient {
    constructor({ fetchImpl = globalThis.fetch, onRequest = () => {}, requestGate, loginTimeoutMs = 60000 } = {}) {
        this.fetchImpl = fetchImpl;
        this.requestGate = requestGate;
        this.loginTimeoutMs = loginTimeoutMs;
        this.loginSignal = null;
        this.jar = new CookieJar();
        this.onRequest = onRequest;
        this.parentKey = '';
        this.identity = null;
        this.catalog = null;
        // Where the portal actually stopped answering. Addresses and statuses only.
        this.steps = [];
    }

    trace(step) {
        this.steps.push(step);
        if (this.steps.length > 16) this.steps.shift();
    }

    withSteps(error) {
        if (this.steps.length) error.portalSteps = [...this.steps];
        return error;
    }

    async request(url, options = {}) {
        let current = checkedUrl(url);
        let method = options.method || 'GET';
        let body = options.body;
        let contentType = options.contentType;
        for (let redirect = 0; redirect < 12; redirect += 1) {
            const cookie = await this.jar.getCookieString(current);
            let response;
            try {
                const signal = this.loginSignal
                    ? AbortSignal.any([this.loginSignal, AbortSignal.timeout(25000)]) : AbortSignal.timeout(25000);
                const send = () => {
                    signal.throwIfAborted();
                    return this.fetchImpl(current, {
                        method, body, redirect: 'manual', signal,
                        headers: {
                            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
                            'Accept-Language': 'ko-KR,ko;q=0.9',
                            Accept: 'application/json, text/html;q=0.9, */*;q=0.8',
                            ...(options.referer ? { Referer: checkedUrl(options.referer) } : {}),
                            ...(options.requestedWith ? { 'X-Requested-With': options.requestedWith } : {}),
                            ...(cookie ? { Cookie: cookie } : {}),
                            ...(contentType ? { 'Content-Type': contentType } : {}),
                            ...(method === 'POST' ? { Origin: new URL(current).origin } : {})
                        }
                    });
                };
                response = await (this.requestGate ? this.requestGate.run(send) : send());
            } catch (error) {
                this.trace(`${method} ${new URL(current).origin}${new URL(current).pathname} → ${error?.name === 'TimeoutError' ? 'timeout' : 'network'}`);
                throw this.withSteps(new Error('포털 요청이 완료되지 않았습니다. 저장 요청이었다면 재조회 후 결과를 확인하세요.'));
            }
            this.trace(`${method} ${new URL(current).origin}${new URL(current).pathname} → ${response.status}`);
            this.onRequest({ method, origin: new URL(current).origin, path: new URL(current).pathname, status: response.status });
            for (const value of response.headers.getSetCookie()) await this.jar.setCookie(value, current);
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                const location = response.headers.get('location');
                if (!location) throw new Error('포털 이동 응답에 주소가 없습니다.');
                const next = checkedUrl(location, current);
                // Credentials may never be replayed by a cross-origin 307/308 redirect.
                if ([307, 308].includes(response.status) && method !== 'GET' && new URL(next).origin !== new URL(current).origin) {
                    throw new Error('다른 서버로 인증 본문을 재전송하는 이동은 허용하지 않습니다.');
                }
                if (response.status === 303 || ([301, 302].includes(response.status) && method === 'POST')) {
                    method = 'GET'; body = undefined; contentType = undefined;
                }
                await response.body?.cancel();
                current = next;
                continue;
            }
            if (response.status === 401) throw sessionExpired();
            if (!response.ok) throw new Error(`포털 HTTP ${response.status} 오류입니다.`);
            return { url: current, text: await response.text() };
        }
        throw new Error('포털 로그인 이동 횟수를 초과했습니다.');
    }

    async navigate(url, options) {
        let page = await this.request(url, options);
        let pwExpireSkipped = false;
        let dmisHandoffAttempted = false;
        for (let index = 0; index < 12; index += 1) {
            const current = new URL(page.url);
            if (current.origin === PORTAL_ORIGIN && (current.pathname === PW_EXPIRE_PATH || current.pathname === '/proc/Login.do') && !pwExpireSkipped) {
                const $ = cheerio.load(page.text);
                const form = $('form[name="ptlPg022Form"], #ptlPg022Form').first();
                const hasSkipButton = $('[href*="doPwChangeNext"], [onclick*="doPwChangeNext"]').length > 0;
                if (form.length && hasSkipButton) {
                    pwExpireSkipped = true;
                    const fields = new URLSearchParams();
                    for (const input of form.find('input[name]').toArray()) {
                        fields.append($(input).attr('name'), $(input).attr('value') || '');
                    }
                    const skipped = await this.request(PW_EXPIRE_NEXT_URL, {
                        method: 'POST',
                        body: fields.toString(),
                        contentType: 'application/x-www-form-urlencoded; charset=UTF-8',
                        referer: page.url,
                        requestedWith: 'XMLHttpRequest'
                    });
                    let data = null;
                    try { data = JSON.parse(skipped.text); } catch { data = null; }
                    if (data?.errorCode === 'success' && data?.returnUrl) {
                        this.trace('pwExpire → 다음에 변경하기');
                        page = await this.request(checkedUrl(data.returnUrl, page.url), { referer: page.url });
                        continue;
                    }
                    this.trace('pwExpire → 다음에 변경하기 거절');
                    return page;
                }
            }
            if (current.origin === PORTAL_ORIGIN && current.pathname === '/proc/Login.do') {
                const next = nextHtmlLocation(page.text, page.url);
                if (next) {
                    const nextUrl = new URL(next);
                    if ((nextUrl.origin === PORTAL_ORIGIN && nextUrl.pathname === PW_EXPIRE_PATH)
                        || nextUrl.origin === SSO_ORIGIN || nextUrl.origin === DMIS_ORIGIN) {
                        page = await this.request(next, { referer: page.url });
                        continue;
                    }
                }
                const $ = cheerio.load(page.text);
                const form = findAutoSubmitForm($, page.url, (action) => (
                    (action.origin === PORTAL_ORIGIN && action.pathname === PW_EXPIRE_PATH)
                    || (action.origin === SSO_ORIGIN && (action.pathname === '/svc/tk/AuthFederate.do' || action.pathname === '/svc/tk/Auth.do'))
                ));
                if (form) {
                    const fields = collectHiddenFormFields($, form, '포털 이동 폼의 필드 형식이 변경되었습니다.');
                    page = await this.request(checkedUrl(form.attr('action'), page.url), {
                        method: 'POST', body: fields.toString(), contentType: 'application/x-www-form-urlencoded', referer: page.url
                    });
                    continue;
                }
            }
            if (pwExpireSkipped && current.origin === PORTAL_ORIGIN && current.pathname !== PW_EXPIRE_PATH
                && current.pathname !== '/login_real.jsp' && !/id=["']loginFrm["']|name=["']loginFrm["']/.test(page.text)) {
                const next = nextHtmlLocation(page.text, page.url);
                if (next) {
                    const nextUrl = new URL(next);
                    if (nextUrl.origin === SSO_ORIGIN || nextUrl.origin === DMIS_ORIGIN) {
                        page = await this.request(next, { referer: page.url });
                        continue;
                    }
                }
                if (!dmisHandoffAttempted) {
                    dmisHandoffAttempted = true;
                    this.trace('pwExpire → DMIS 이동');
                    page = await this.request(`${DMIS_ORIGIN}/`, { referer: page.url });
                    continue;
                }
            }
            if (current.origin === SSO_ORIGIN && (current.pathname === '/svc/tk/AuthFederate.do' || current.pathname === '/svc/tk/Auth.do')) {
                const $ = cheerio.load(page.text);
                const form = findAutoSubmitForm($, page.url, (action) => action.origin === DMIS_ORIGIN && action.pathname === '/exsignon/sso/sso_identify.jsp');
                if (form) {
                    const fields = collectHiddenFormFields($, form, 'SSO 인증 폼의 필드 형식이 변경되었습니다.');
                    if (fields.get('status') === 'failure') {
                        this.trace('SSO → failure');
                        return page;
                    }
                    if (!fields.has('t') || !fields.get('t')) throw new Error('SSO 인증 토큰이 없습니다.');
                    page = await this.request(checkedUrl(form.attr('action'), page.url), {
                        method: 'POST', body: fields.toString(), contentType: 'application/x-www-form-urlencoded', referer: page.url
                    });
                    continue;
                }
                return page;
            }
            // Other pages contain conditional logout handlers that must not be followed.
            if (current.origin !== DMIS_ORIGIN || current.pathname !== '/') return page;
            const next = nextHtmlLocation(page.text, page.url);
            if (!next || next === page.url) return page;
            if (new URL(next).pathname !== '/exsignon/sso/sso_index.jsp') throw new Error('포털 시작 페이지의 이동 형식이 변경되었습니다.');
            page = await this.request(next);
        }
        throw new Error('포털 HTML 로그인 이동 횟수를 초과했습니다.');
    }

    async json(path, payload, command) {
        const response = await this.request(new URL(path, DMIS_ORIGIN).href, {
            method: 'POST', body: JSON.stringify(payload), contentType: 'application/json; charset=UTF-8'
        });
        let data;
        try { data = JSON.parse(response.text); } catch {
            if (new URL(response.url).origin !== DMIS_ORIGIN || /id=["']loginFrm["']|로그인.*(종료|필요)|세션.*(종료|만료)/.test(response.text)) {
                this.trace(`${command} → 로그인 화면 응답`);
                throw sessionExpired();
            }
            this.trace(`${command} → JSON 아님`);
            throw new Error(`${command} 응답이 JSON이 아닙니다. 인증 또는 점검 상태를 확인해주세요.`);
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${command} 응답 형식이 올바르지 않습니다.`);
        if (/(?:로그인.*(?:종료|필요)|세션.*(?:종료|만료|없)|중복\s*로그인)/.test(`${data.dmMain?.errMessage || ''} ${data.dmMain?.strMessage || ''}`)) {
            this.trace(`${command} → 세션 오류 응답`);
            throw sessionExpired();
        }
        if (data.dmMain?.errMessage) {
            const summary = String(data.dmMain.errMessage).replace(/\s+/g, ' ').replace(/\d{5,}/g, '***').trim().slice(0, 80);
            this.trace(`${command} → 거절: ${summary}`);
            throw new Error(`${command} 요청을 포털이 거절했습니다. 로그인 세션 또는 입력 조건을 확인해주세요.`);
        }
        return data;
    }

    async command(command, requestKey = null, extraData = {}) {
        if (!['OnLoad', 'FindWork', 'Chgdeptcd', 'Bef', 'List', 'Checkweek', 'Vacation', 'Holi'].includes(command)) {
            throw new Error('허용되지 않은 조회 명령입니다.');
        }
        const payload = { param: { strCommand: [command], strParentKeyValue9: [this.parentKey] } };
        if (requestKey) payload.data = { requestKey, ...extraData };
        return this.json('/sub.SubWorkSchoE.do', payload, command);
    }

    async save(requestKey, row) {
        if (this.identity?.canUpdate !== 'Y' || row.STUDENT_NO !== this.identity.studentNo
            || requestKey.strStudentNo !== this.identity.studentNo || row.sts !== 'i'
            || row.CONFIRM_YN || row.CONFIRM_DT) {
            throw new Error('본인 계정의 미승인 신규 일지만 저장할 수 있습니다.');
        }
        return this.sendRow(requestKey, row);
    }

    async change(requestKey, row) {
        const keys = ['YEAR', 'SEQ', 'SCHO_CD', 'WORK_DEPT_CD', 'WORK_DT', 'STUDENT_NO'];
        if (this.identity?.canUpdate !== 'Y' || String(row.STUDENT_NO) !== this.identity.studentNo
            || requestKey.strStudentNo !== this.identity.studentNo || !['u', 'd'].includes(row.sts)
            || String(row.CONFIRM_YN || '').toUpperCase() === 'Y' || row.CONFIRM_DT
            || keys.some((key) => !String(row[key] || '') || String(row[`${key}__origin`]) !== String(row[key]))
            || String(row.SCHO_CD) !== requestKey.strSchoCd || String(row.WORK_DEPT_CD) !== requestKey.strWorkDeptCd) {
            throw new Error('본인 미확인 일지의 원본 기본키가 일치해야 수정·삭제할 수 있습니다.');
        }
        return this.sendRow(requestKey, row);
    }

    async sendRow(requestKey, row) {
        return this.json('/sub.SubWorkSchoE.do', {
            param: {
                strCommand: ['Save'], strParentKeyValue9: [this.parentKey],
                _PATAM_AS_TABLE: ['subworkmaster,sub_work_master,dsListMain'],
                subworkmasterKEYVALUE: ['YEAR,SEQ,SCHO_CD,WORK_DEPT_CD,WORK_DT,STUDENT_NO'],
                subworkmasterKEYDATA: ['confirm_yn,confirm_dt,st_hhmi,end_hhmi,work_mi1,remark']
            },
            data: { requestKey, dsListMain: [row] }
        }, 'Save');
    }

    async login(portalId, portalPassword, onStage = () => {}) {
        this.loginSignal = AbortSignal.timeout(this.loginTimeoutMs);
        this.steps = [];
        try {
            return await this.#authenticate(portalId, portalPassword, onStage);
        } catch (error) {
            // Which portal step stopped answering is the only way to tell a wrong password
            // from a portal outage, a changed login page or a blocked account.
            throw this.withSteps(error);
        } finally {
            this.loginSignal = null;
        }
    }

    async #authenticate(portalId, portalPassword, onStage) {
        onStage('학교 포털 로그인 화면을 확인합니다.', 2);
        const initial = await this.request(LOGIN_URL);
        const $ = cheerio.load(initial.text);
        const form = $('#loginFrm');
        if (!form.length || !form.find('[name="user_id"]').length) throw new Error('학교 로그인 폼 형식이 변경되었습니다.');
        const fields = new URLSearchParams();
        for (const input of form.find('input[name]').toArray()) {
            const name = $(input).attr('name');
            fields.set(name, $(input).attr('value') || '');
        }
        fields.set('user_id', portalId);
        fields.set('user_password', portalPassword);
        onStage('학교 포털 로그인과 SSO 인증을 진행합니다.', 5);
        let landing = null;
        try {
            landing = await this.navigate('https://portal.dongyang.ac.kr/proc/Login.do?targetId=DMIS&RelayState=/', {
                method: 'POST', body: fields.toString(), contentType: 'application/x-www-form-urlencoded', referer: initial.url
            });
            return await this.#initializeSession(onStage);
        } catch (error) {
            // A brand-new login that lands on the portal's session error was refused, not aged out.
            if (error.code === 'PORTAL_AUTH_EXPIRED') throw landingRefusal(landing);
            throw error;
        }
    }

    async refreshSession(onStage = () => {}) {
        if (!this.identity) throw sessionExpired();
        this.loginSignal = AbortSignal.timeout(this.loginTimeoutMs);
        try {
            onStage('기존 포털 세션의 접속 시간을 연장합니다.', 2);
            const reset = await this.json('/sys.Main.do', { param: { strCommand: ['Resettime'] } }, 'Resettime');
            if (!reset.dmMain || typeof reset.dmMain !== 'object' || Array.isArray(reset.dmMain)) {
                throw new Error('포털 세션 연장 응답 형식이 변경되었습니다.');
            }
            return await this.#initializeSession(onStage, this.identity.studentNo);
        }
        catch (error) { throw this.withSteps(error); }
        finally { this.loginSignal = null; }
    }

    async #initializeSession(onStage, expectedStudentNo = null) {
        onStage(expectedStudentNo ? '기존 세션의 근로 메뉴 접근 권한을 확인합니다.' : 'SSO 인증 완료, 근로 메뉴 접근 권한을 확인합니다.', 12);
        const menu = await this.json('/sys.Main.do', {
            param: { MENU_ID: ['SubWorkSchoE_SCH'], OPRT_ROLE_ID: [''], strCommand: ['MenuAuth'] }
        }, 'MenuAuth');
        this.parentKey = String(menu.dmMain?.strParentKeyValue9 || '');
        onStage('본인 학생 정보를 확인합니다.', 15);
        const header = await this.json('/cmn.CmnAppHeader.do', {
            param: { strCommand: ['Onload'] }, data: { dmOprtRole: { strMenuId: 'SubWorkSchoE_SCH' } }
        }, 'Header');
        const identity = requireArray(header, 'systemInfo', 'Header')[0];
        if (!identity?.PGUSER_MEMBER_NO || !identity?.PGUSER_NM) throw new Error('포털 로그인 계정 정보를 확인하지 못했습니다.');
        if (expectedStudentNo && String(identity.PGUSER_MEMBER_NO) !== expectedStudentNo) {
            throw new Error('포털 세션의 학생 정보가 바뀌어 재사용을 중단했습니다. 다시 연결해주세요.');
        }
        this.identity = { studentNo: String(identity.PGUSER_MEMBER_NO), name: String(identity.PGUSER_NM) };
        onStage('장학 유형과 근무지 선택 목록을 불러옵니다.', 18);
        this.catalog = await this.command('OnLoad');
        requireArray(this.catalog, 'listSchoCd', 'OnLoad');
        requireArray(this.catalog, 'listWorkDeptCd', 'OnLoad');
        const permissions = requireArray(this.catalog, 'systemInfo', 'OnLoad')[0];
        this.identity.canUpdate = String(permissions?.PGAUTH_UPD_POSB_YN || '');
        return this;
    }

    requestKey(year, month, assignment = {}) {
        if (!this.identity) throw new Error('포털 로그인이 필요합니다.');
        return {
            strYear: String(month < 3 ? year - 1 : year), strMonth: String(month).padStart(2, '0'),
            strSchoCd: String(assignment.scholarshipCode || ''), strWorkDeptCd: String(assignment.workDepartmentCode || ''),
            strStudentNo: this.identity.studentNo, strStudentNm: this.identity.name,
            strStatus: '', strCheckDate: '', strworkdt: '', strnat: '', strDt: '', strNm: this.identity.name
        };
    }

    async close() {
        await this.jar.removeAllCookies();
        this.identity = null; this.catalog = null; this.parentKey = '';
    }
}

module.exports = { PortalHttpClient, checkedUrl, nextHtmlLocation, requireArray };
