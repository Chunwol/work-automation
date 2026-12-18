const http = require('node:http');

function createKosafProxy(target = 'http://kosaf-monitor:3212') {
    const url = new URL(target);
    if (url.protocol !== 'http:') throw new Error('KOSAF monitor target must use internal HTTP');
    return (req, res) => {
        const limit = 160 * 1024;
        if (Number(req.headers['content-length'] || 0) > limit) {
            return res.status(413).send('요청 크기를 확인해주세요.');
        }
        const headers = { ...req.headers, host: url.host };
        for (const name of ['connection', 'transfer-encoding', 'upgrade', 'proxy-connection']) delete headers[name];
        const upstream = http.request({ hostname: url.hostname, port: url.port || 80,
            path: req.url, method: req.method, headers, timeout: 240000 }, response => {
            res.status(response.statusCode || 502);
            for (const [name, value] of Object.entries(response.headers)) {
                if (value !== undefined && !['connection', 'transfer-encoding'].includes(name)) res.setHeader(name, value);
            }
            response.pipe(res);
        });
        let bytes = 0;
        req.on('data', chunk => {
            bytes += chunk.length;
            if (bytes > limit) {
                upstream.destroy();
                if (!res.headersSent) res.status(413).send('요청 크기를 확인해주세요.');
            }
        });
        req.on('aborted', () => upstream.destroy());
        upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
        upstream.on('error', () => {
            if (!res.headersSent) res.status(502).send('장학재단 알림 서비스에 연결하지 못했습니다.');
        });
        req.pipe(upstream);
    };
}

module.exports = { createKosafProxy };
