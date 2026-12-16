const assert = require('node:assert/strict');
const http = require('node:http');
const { after, before, test } = require('node:test');
const express = require('express');
const request = require('supertest');
const { createKosafProxy } = require('../src/lib/kosaf-proxy');

let server;
let app;
before(async () => {
    server = http.createServer((req, res) => {
        if (req.url === '/health') {
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ok: true}));
            return;
        }
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({path: req.url, method: req.method, body: Buffer.concat(chunks).toString()}));
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    app = express();
    app.use('/kosaf', createKosafProxy(`http://127.0.0.1:${server.address().port}`));
});
after(() => server?.close());

test('serves the monitor through the worklog path', async () => {
    const response = await request(app).get('/kosaf/health');
    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
});

test('forwards certificate uploads without parsing or logging their body', async () => {
    const response = await request(app).put('/kosaf/api/certificate').send('opaque-body');
    assert.equal(response.status, 200);
    assert.equal(response.body.path, '/api/certificate');
    assert.equal(response.body.body, 'opaque-body');
});

test('rejects oversized uploads', async () => {
    const response = await request(app).put('/kosaf/api/certificate').send('x'.repeat(180 * 1024));
    assert.equal(response.status, 413);
});
