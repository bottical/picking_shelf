const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync('js/pages/inject.js', 'utf8');
const stateManagerSource = fs.readFileSync('js/state-manager.js', 'utf8');

function setup(format, { excelRows, mismatch } = {}) {
    const elements = new Map();
    const writes = [];
    const logs = [];
    const alerts = [];
    const readers = [];
    let grouped;
    let exportedCsv;
    const initialState = { splits: { 1: 1 }, slots: { '1-1': { skus: ['001'] } }, progressSummary: { total: 1, completed: 1 }, config: { csvFormat: format } };
    const state = structuredClone(initialState);
    const element = (id) => {
        if (!elements.has(id)) {
            elements.set(id, {
                children: [],
                events: {},
                style: {},
                classList: { add() {}, remove() {} },
                addEventListener(type, handler) { this.events[type] = handler; },
                set innerHTML(value) { this.html = value; this.children = []; },
                get innerHTML() { return this.html || ''; },
                appendChild(child) { this.children.push(child); }
            });
        }
        return elements.get(id);
    };

    const normalizationContext = { window: {} };
    vm.runInNewContext(stateManagerSource, normalizationContext);
    const { normalizeJanValue } = normalizationContext.StateManager.prototype;
    vm.runInNewContext(source, {
        document: {
            addEventListener(type, callback) { if (type === 'DOMContentLoaded') callback(); },
            getElementById: element,
            querySelectorAll: () => [],
            createElement: () => ({ style: {}, click() {} }),
            body: { appendChild() {}, removeChild() {} }
        },
        window: {
            getValidConfiguredBays: () => 1,
            NavigationGuard: { createNavigationHelpers: () => ({ installBeforeUnloadGuard() {} }) }
        },
        StateManager: class {
            constructor() { this.state = state; this.localUiState = {}; }
            normalizeJanValue(value) { return normalizeJanValue(value); }
            async replaceAllPickLists(data) { writes.push('replace'); grouped = data; }
            async update(data) { writes.push('update'); Object.assign(state, data); }
            async verifyPickListCount(expected) {
                writes.push('verify');
                return { ok: !mismatch, expected, actual: mismatch ? expected - 1 : expected };
            }
        },
        AudioManager: {},
        Blob,
        URL: {
            createObjectURL(blob) { exportedCsv = blob.text(); return 'blob:slot-layout'; },
            revokeObjectURL() {}
        },
        FileReader: class {
            readAsText(file) { this.onload({ target: { result: file.text } }); }
            readAsArrayBuffer(file) {
                readers.push(this);
                this.complete = () => this.onload({ target: { result: Uint8Array.from(file.bytes).buffer } });
            }
        },
        XLSX: excelRows && {
            read: () => ({ SheetNames: ['Sheet1'], Sheets: { Sheet1: {} } }),
            utils: { sheet_to_json: () => excelRows }
        },
        TextDecoder,
        performance,
        alert: (msg) => alerts.push(msg),
        console: { info: (...args) => logs.push(args.join(' ')), warn: (...args) => logs.push(args.join(' ')) }
    });

    const button = element('loadCsvBtn');
    const status = element('importIntegrityStatus');
    return {
        button, status, logs, alerts, writes, readers, state, initialState, element,
        get grouped() { return grouped; },
        get exportedCsv() { return exportedCsv; },
        get details() { return status.children.map(child => child.textContent).join('\n'); },
        start(data, name = 'test.csv') {
            element('csvFile').files = [{ name, bytes: typeof data === 'string' ? Buffer.from(data) : data }];
            button.events.click();
        },
        async import(data, name) {
            this.start(data, name);
            await readers.at(-1).complete();
        }
    };
}

const basicFormat = { skipHeader: true, pickCol: 1, janCol: 2, qtyCol: 3 };
const quote = (value) => '"' + value.replaceAll('"', '""') + '"';

test('imports 63 logical rows from a synthetic 42-column report without losing six multiline details', async () => {
    const app = setup({ skipHeader: true, pickCol: 1, janCol: 38, qtyCol: 42 });
    const pickNo = (index) => '00090000000000000' + String(index).padStart(2, '0');
    const jan = (index) => '00000000000' + String(index % 24).padStart(2, '0');
    const row = (pick, sku, qty, memo = '') => {
        const fields = Array(42).fill('');
        fields[0] = pick;
        fields[34] = memo ? quote(memo) : '';
        fields[37] = sku;
        fields[41] = qty;
        return fields.join(',');
    };
    const header = Array.from({ length: 42 }, (_, index) => '列' + (index + 1)).join(',');
    const valid = Array.from({ length: 44 }, (_, i) =>
        row(pickNo(i % 31), jan(i), i < 21 ? '2' : '1', i < 6 ? '備考\r\n続き, "引用"' : ''));
    const excluded = Array.from({ length: 19 }, (_, i) => row(pickNo(i), '', i % 2 ? '0' : ''));
    await app.import('\uFEFF' + [header, ...valid, ...excluded].join('\r\n'));
    assert.deepEqual(app.writes, ['replace', 'update', 'verify']);
    assert.equal(Object.keys(app.grouped).length, 31);
    for (let i = 0; i < 6; i++) assert.equal(app.grouped[pickNo(i)][0].jan, jan(i));
    assert.match(app.status.innerHTML, /24品目.*65個.*31 \/ 31件/);
    assert.match(app.details, /CSV明細数：63行[\s\S]*有効明細数：44行[\s\S]*対象外明細：19行/);
    assert.match(app.details, /CSV構造異常：0件/);
    assert.match(app.logs[0], /UTF-8 BOM/);
});

test('preserves mixed record separators, quoted cell content, optional mapping and existing aggregation', async () => {
    const app = setup({ ...basicFormat, labelCol: 4, productCodeCol: 5, productNameCol: 6 });
    await app.import('No,JAN,Qty,Label,Code,Name\r \t \n' +
        '0001,００１,2,"日本語,\r\n""限定""",A,商品\n' +
        '0001,001,3,別名,A,商品\r0002,001,1,,B,商品,,\r\n' +
        '0002,002,4,,C,');
    assert.equal(app.grouped['0001'][0].productLabel, '日本語,\r\n"限定"');
    assert.equal(app.grouped['0001'].length, 2);
    assert.equal(app.grouped['0002'][0].productLabel, 'B / 商品');
    assert.equal(app.grouped['0002'][1].productLabel, 'C');
    assert.equal(app.state.injectList['001'], 6);
    assert.equal(app.state.injectList['002'], 4);
    assert.match(app.element('scanMsg').textContent, /複数の商品表示名/);
    assert.doesNotMatch(app.logs.join('\n'), /日本語|別名/);
    assert.match(app.logs[0], /UTF-8$/);
});

test('decodes CP932 text including a Windows extension character', async () => {
    const app = setup({ ...basicFormat, productNameCol: 4 });
    // CP932: 日本語① (the circled number is a Windows extension).
    const fixture = Buffer.concat([Buffer.from('No,JAN,Qty,Name\n1,0001,5,'), Buffer.from('93fa967b8cea8740', 'hex')]);
    await app.import(fixture);
    assert.equal(app.grouped['1'][0].productName, '日本語①');
    assert.match(app.logs[0], /Shift-JIS$/);
});

test('reports exclusions once per detail, lists excluded pick numbers, and renders file values as text', async () => {
    const app = setup({ ...basicFormat, productCodeCol: 4 });
    await app.import('No,JAN,Qty,Code\n' + [
        'A,01,2,x', 'A,,,x', 'B,,0,x', '<b>,,3,<img>', ',02,4,x',
        ...Array(11).fill('C,,2,x')
    ].join('\n'));
    assert.match(app.status.innerHTML, /完了（要確認）/);
    assert.doesNotMatch(app.status.innerHTML, /<img>/);
    assert.match(app.details, /論理レコード5 \/ ピッキングNo\. <b> \/ 商品コード <img> \/ 数量 3/);
    assert.match(app.details, /CSV内ピッキングNo.数：4件/);
    assert.match(app.details, /有効明細数：1行/);
    assert.match(app.details, /対象外明細：2行/);
    assert.match(app.details, /JAN未設定かつ数量あり：12行/);
    assert.match(app.details, /ピッキングNo.未設定（JANあり）：1行/);
    assert.match(app.details, /登録対象外ピッキングNo.：3件/);
    assert.match(app.details, /他 3行[\s\S]*B：JAN未設定・数量なし/);
});

test('accepts both omitted and empty trailing columns when they are unmapped', async () => {
    const app = setup(basicFormat);
    await app.import('No,JAN,Qty,Memo\n001,4900000000001,2,\n002,4900000000002,3');
    assert.deepEqual(app.writes, ['replace', 'update', 'verify']);
    assert.equal(app.grouped['001'][0].qty, 2);
    assert.equal(app.grouped['002'][0].qty, 3);
    assert.match(app.status.innerHTML, /正常完了/);
});

test('rejects a missing mapped trailing column before Firestore writes', async () => {
    const app = setup({ ...basicFormat, labelCol: 4 });
    await app.import('No,JAN,Qty,Memo\n001,4900000000001,2,\n002,4900000000002,3');
    assert.match(app.status.innerHTML, /中止/);
    assert.match(app.details, /論理レコード3、3列.*4列以上/);
    assert.deepEqual(app.writes, []);
    assert.deepEqual(app.state, app.initialState);
});

test('blocks malformed CSV before Firestore writes and reenables the import button', async (t) => {
    const header = 'No,JAN,Qty\r\n';
    const cases = [
        [header + '1,001,2\r\n2,"002,3', /論理レコード3.*引用符が閉じられていません/],
        [header + '1,00"1,2', /論理レコード2.*引用符の位置が不正/],
        [header + '1,"001"x,2', /論理レコード2.*引用符の位置が不正/],
        ['No,JAN\r\n1,001,1', /論理レコード1、2列/],
        [header + '1,001,2\r\n2,003', /論理レコード3、2列/],
        [header + '1,001,2,extra', /論理レコード2、4列/],
        [Buffer.from([0x82]), /文字コードを確認/]
    ];
    for (const [index, [input, message]] of cases.entries()) {
        await t.test('malformed input ' + (index + 1), async () => {
            const app = setup(basicFormat);
            app.start(input);
            app.start(input);
            assert.equal(app.button.disabled, true);
            assert.equal(app.readers.length, 1);
            await app.readers[0].complete();
            assert.equal(app.button.disabled, false);
            assert.match(app.status.innerHTML, /中止/);
            assert.match(app.details, message);
            assert.deepEqual(app.writes, []);
            assert.deepEqual(app.state, app.initialState);
        });
    }
});

test('retains Excel row handling and requires successful server verification for completion', async () => {
    const excel = setup(basicFormat, { excelRows: [['No', 'JAN', 'Qty'], ['01', '002', '3'], ['short']] });
    await excel.import('', 'test.xlsx');
    assert.equal(excel.grouped['01'][0].jan, '002');
    assert.match(excel.status.innerHTML, /正常完了/);
    assert.equal(excel.details, '');

    const csv = setup({ ...basicFormat, skipHeader: false }, { mismatch: true });
    await csv.import('01,002,3');
    assert.deepEqual(csv.writes, ['replace', 'update', 'verify']);
    assert.match(csv.status.innerHTML, /正常に完了していません/);
});

test('round trips the existing slot layout CSV through export and import preview', async () => {
    const app = setup(basicFormat);
    await app.import('No,JAN,Qty\n01,001,3');
    app.element('exportSlotLayoutBtn').events.click();
    const text = await app.exportedCsv;
    assert.match(text, /bay_no,logical_slot_no,jan,reference_qty,assignment_status\n1,1,001,3,assigned/);
    app.element('slotCsvFile').files = [{ name: 'slots.csv', text }];
    await app.element('importSlotLayoutBtn').events.click();
    assert.match(app.element('slotImportPreviewSummary').innerHTML, /採用件数<\/div>\s*<div[^>]*>1<\/div>/);
    assert.deepEqual(app.writes, ['replace', 'update', 'verify']);
});
