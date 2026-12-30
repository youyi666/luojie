'use strict';
const { loadTools } = require('./settings.cjs');
const { protectedTool, GUARDED_ENTRY } = require('./residential.cjs');
const fronts = require('./front-routes.cjs');

// Called after a validated config reload. A residential front is independent
// from the ordinary selection; saving an AI-only exit must not switch MAIN.
async function applySelections(settings, previousGroups, client, tools = loadTools()) {
    await fronts.activate(settings, client);
    const all = (await client.proxies()).proxies || {};
    if (settings.residential.scope === 'all') {
        await client.select('PROJECT_PROXY', settings.residential.node);
    } else {
        const previous = previousGroups.PROJECT_PROXY?.now;
        if (previous && all.PROJECT_PROXY?.all?.includes(previous)) {
            await client.select('PROJECT_PROXY', previous);
        }
        // If the previous choice disappeared, retain the new config's valid
        // MAIN default; never substitute the residential front implicitly.
    }
    for (const tool of tools) {
        if (settings.linePolicies?.[tool.id] && settings.residential.scope!=='all' && !protectedTool(settings,tool.id)) continue;
        await client.select(tool.group, protectedTool(settings, tool.id) ? GUARDED_ENTRY
            : settings.residential.scope === 'all' ? settings.residential.node : 'PROJECT_PROXY');
    }
    await client.select('AI_EXIT_PIN', settings.residential.node);
}

module.exports = { applySelections };
