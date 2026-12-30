'use strict';
// Independent, offline timed rollback for live routing acceptance. A unique
// marker arms this worker; deleting it disarms only this specific test.
const fs = require('fs'), path = require('path');
const { PATHS, writeJson } = require('../src/settings.cjs');
const marker = path.join(PATHS.state, 'computer-acceptance.json');
async function main() {
    const id = process.argv[2], seconds = Number(process.argv[3] || 150);
    writeJson(marker, { id, pid: process.pid, armed: true });
    await new Promise(r => setTimeout(r, seconds * 1000));
    let state; try { state = JSON.parse(fs.readFileSync(marker, 'utf8')); } catch { return; }
    if (state.id !== id || !state.armed) return;
    try { const result = await require('../src/computer.cjs').create().stop(); writeJson(marker, { id, armed: false, result }); }
    catch (e) { writeJson(marker, { id, armed: false, error: e.message }); }
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
