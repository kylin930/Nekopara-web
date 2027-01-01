import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const engine = fileURLToPath(new URL('../engine/', import.meta.url));
const read = file => fs.readFileSync(file, 'utf16le').replace(/\r\n/g, '\n');

test('重新准备数据时保留 Web 启动修复，已内联的类只注入一次', t => {
  const temp = fs.mkdtempSync(path.join(engine, '.prepare-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const data = path.join(temp, 'data');
  const output = path.join(temp, 'output');
  fs.mkdirSync(path.join(data, 'system'), { recursive: true });
  fs.mkdirSync(path.join(data, 'main'));
  fs.copyFileSync(path.join(engine, 'gamedata/system/Initialize.tjs'), path.join(data, 'system/Initialize.tjs'));
  fs.writeFileSync(path.join(data, 'system/world.tjs'), 'typeof GdiPlus');
  fs.writeFileSync(path.join(data, 'main/custom.tjs'),
    '\uFEFFkag.registerExEvent();\nKAGLoadScript("nw_extra.tjs");\nid = conv(System.getCurrentUILangName());', 'utf16le');
  execFileSync(process.execPath, [path.join(engine, 'prepare-gamedata.mjs'), temp, output]);
  for (const file of ['system/Initialize.tjs', 'polyfill/kagparser.tjs', 'polyfill/menuitem.tjs', 'polyfill/scripts.tjs']) {
    assert.equal(read(path.join(output, file)), read(path.join(engine, 'gamedata', file)), file);
  }
  assert.match(read(path.join(output, 'system/world.tjs')), /typeof global\.GdiPlus/);
  const custom = read(path.join(output, 'main/custom.tjs'));
  assert.match(custom, /typeof kag\.registerExEvent/);
  assert.match(custom, /global\.CSVParser = RegExpCSVParser/);
  assert.match(custom, /typeof System\.getCurrentUILangName/);
});
