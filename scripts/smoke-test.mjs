// Smoke test for the production build: starts dist/server/entry.mjs against a
// GYB backup made of the messages in scripts/fixtures and checks the pages and API routes the UI relies on.
// CI runs it after deleting node_modules, to prove the bundled server
// (see astro.config.mjs) does not depend on it. Uses Node built-ins only.
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PORT = process.env.SMOKE_PORT || '4399';
const BASE = `http://127.0.0.1:${PORT}`;

const fixture = name => readFileSync(new URL(`./fixtures/${name}.eml`, import.meta.url));

// Deeply nested HTML, which can stall or crash a parser: generated because of its size
const NESTING = 20000;
const nestedHtml = '<div>'.repeat(NESTING) + 'deep' + '</div>'.repeat(NESTING);
const nestedEml = `Subject: Nested\r\nMIME-Version: 1.0\r\nContent-Type: text/html\r\n\r\n${nestedHtml}\r\n`;
const PARSE_TIMEOUT_MS = 10000;

// Each message is stored in the backup and fetched through /api/email/<name>.
// "expected" holds exact values: mailparser swallows some conversion errors and
// returns an empty text, so a 200 response alone proves nothing.
const messages = [
    {
        // Quoted-printable ISO-8859-1, attachments with ASCII and non-ASCII names
        name: 'attachment',
        eml: fixture('attachment'),
        expected: {
            subject: 'Café',
            text: 'Grüße aus Köln',
            attachments: ['report.txt', 'perché €.pdf']
        }
    },
    {
        name: 'html-only',
        eml: fixture('html-only'),
        expected: {
            subject: 'HTML only',
            text: 'TITOLO\n\nCiao mondo & perché\n\n * uno\n * due\n\nlink [https://example.org]',
            html: '<html><head><style>p{color:red}</style></head><body><h1>Titolo</h1><p>Ciao <b>mondo</b> &amp; perché</p><ul><li>uno</li><li>due</li></ul><a href="https://example.org">link</a></body></html>'
        }
    },
    {
        name: 'alternative',
        eml: fixture('alternative'),
        expected: { text: 'Plain version', html: '<p>Rich <b>version</b></p>' }
    },
    {
        // The cid: reference must become a data: URI, or the image is not shown
        name: 'inline-image',
        eml: fixture('inline-image'),
        expected: {
            html: '<p>Logo: <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="></p>'
        }
    },
    {
        // Raw 8-bit body: lost if the file is decoded as UTF-8 before parsing
        name: 'latin1-8bit',
        eml: fixture('latin1-8bit'),
        expected: { text: 'Grüße aus Köln', original: fixture('latin1-8bit').toString('latin1').trim() }
    },
    {
        // UTF-8 and ISO-8859-2 parts in one message: both must be readable
        name: 'mixed-charsets',
        eml: fixture('mixed-charsets'),
        expected: {
            text: 'Perché €\nZażółć',
            originalLines: ['Perché €', 'Zażółć']
        }
    },
    {
        // Each part must use its own charset; the one named in the body text is a decoy
        name: 'two-8bit-charsets',
        eml: fixture('two-8bit-charsets'),
        expected: {
            text: 'Grüße aus Köln\ncharset=KOI8-R\nZażółć',
            originalLines: ['Grüße aus Köln', 'Zażółć']
        }
    },
    {
        name: 'nested-html',
        eml: nestedEml,
        expected: { subject: 'Nested', html: nestedHtml }
    },
    {
        // Not an email: must not take the server down
        name: 'corrupt',
        eml: Buffer.from([0x00, 0xff, 0xfe, 0x0d, 0x0a, 0x80, 0x00, 0xc3, 0x28]),
        expected: { subject: '' }
    },
    {
        // In the database but not on disk
        name: 'missing',
        eml: null,
        expected: { subject: '(Subject not available)' },
        error: 'EML file is missing or inaccessible'
    }
];

const accountsDir = mkdtempSync(join(tmpdir(), 'webgyb-smoke-'));
const accountDir = join(accountsDir, 'smoke');
mkdirSync(join(accountDir, '2026', '01'), { recursive: true });

const db = new DatabaseSync(join(accountDir, 'msg-db.sqlite'));
db.exec(`
    CREATE TABLE settings (name TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE messages (message_num INTEGER PRIMARY KEY, message_filename TEXT,
                           message_internaldate TIMESTAMP, from_address TEXT);
    CREATE TABLE labels (message_num INTEGER, label TEXT);
    CREATE TABLE uids (message_num INTEGER, uid TEXT PRIMARY KEY);
    INSERT INTO settings VALUES ('email_address', 'smoke@example.com'), ('db_version', '6');
`);
messages.forEach(({ name, eml }, index) => {
    const num = index + 1;
    const filename = `2026/01/${name}.eml`;
    if (eml !== null) writeFileSync(join(accountDir, filename), eml);
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?)').run(num, filename, '2026-01-05 10:00:00', 'sender@example.org');
    db.prepare('INSERT INTO labels VALUES (?, ?)').run(num, 'INBOX');
    db.prepare('INSERT INTO uids VALUES (?, ?)').run(num, name);
});
db.close();

const server = spawn(process.execPath, ['dist/server/entry.mjs'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT, GYB_ACCOUNTS_DIR: accountsDir },
    stdio: ['ignore', 'inherit', 'inherit']
});

const failures = [];
function check(name, condition) {
    console.log(`${condition ? 'ok  ' : 'FAIL'} ${name}`);
    if (!condition) failures.push(name);
}

function checkEqual(name, actual, expected) {
    const equal = JSON.stringify(actual) === JSON.stringify(expected);
    check(name, equal);
    if (!equal) {
        console.log(`       expected: ${JSON.stringify(expected)?.slice(0, 300)}`);
        console.log(`       actual:   ${JSON.stringify(actual)?.slice(0, 300)}`);
    }
}

async function get(path) {
    const response = await fetch(BASE + path, { signal: AbortSignal.timeout(PARSE_TIMEOUT_MS) });
    const body = Buffer.from(await response.arrayBuffer());
    return { status: response.status, body: body.toString('utf8'), bytes: body };
}

try {
    let up = false;
    for (let i = 0; i < 60 && !up && server.exitCode === null; i++) {
        up = await fetch(BASE + '/').then(() => true, () => false);
        if (!up) await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (!up) throw new Error('server did not start');

    const page = await get('/');
    check('GET / returns the app page', page.status === 200 && page.body.includes('<html'));

    const accounts = await get('/api/accounts');
    check('GET /api/accounts lists the account', accounts.status === 200 && accounts.body.includes('smoke'));

    const emails = await get('/api/emails?label=INBOX');
    const listed = emails.status === 200 ? JSON.parse(emails.body).emails : [];
    checkEqual('GET /api/emails lists every message', listed.map(e => e.uid).sort(), messages.map(m => m.name).sort());
    checkEqual('GET /api/emails decodes the subject', listed.find(e => e.uid === 'attachment')?.subject, 'Café');

    for (const { name, expected, error } of messages) {
        try {
            const response = await get(`/api/email/${name}`);
            checkEqual(`${name}: status`, response.status, 200);
            const { email, original, error: actualError } = JSON.parse(response.body);
            checkEqual(`${name}: error`, actualError, error);
            for (const [field, value] of Object.entries(expected)) {
                const actual = field === 'attachments' ? email.attachments?.map(a => a.filename)
                    : field === 'subject' ? email.subject
                    : field === 'original' ? original.trim()
                    : field === 'originalLines' ? original.split('\r\n').filter(line => value.includes(line))
                    : email[field]?.trim();
                checkEqual(`${name}: ${field}`, actual, value);
            }
        } catch (error) {
            // Keep going: the other messages still tell what is broken
            check(`${name}: ${error}`, false);
        }
    }

    const download = await get('/api/email/latin1-8bit/download');
    check('GET /api/email/:uid/download returns the .eml unchanged', download.status === 200 && download.bytes.equals(fixture('latin1-8bit')));
} catch (error) {
    failures.push(String(error));
    console.error(error);
} finally {
    server.kill();
    rmSync(accountsDir, { recursive: true, force: true });
}

if (failures.length > 0) {
    console.error(`Smoke test failed: ${failures.length} check(s)`);
    process.exit(1);
}
console.log('Smoke test passed');
