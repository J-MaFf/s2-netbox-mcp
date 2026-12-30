#!/usr/bin/env node
import 'dotenv/config';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfigFromEnv, NetboxConfigError } from './config.js';
import { NetboxClient } from './netboxClient.js';
import { NBAPI_COMMANDS } from './commands.js';
import { runNbapiTool, READ_ONLY_TOOL, type ToolGateFlags } from './toolHelpers.js';
import { buildInstructions } from './instructions.js';
import { registerShutdownHandlers } from './shutdown.js';
import { SERVER_VERSION } from './version.js';
import { registerGuideTool } from './tools/guide.js';
import { registerPersonTools } from './tools/person.js';
import { registerAccessLevelTools } from './tools/accessLevel.js';
import { registerPortalTools } from './tools/portal.js';
import { registerEventsTools } from './tools/events.js';
import { registerTimeSpecTools } from './tools/timeSpec.js';
import { registerHolidayTools } from './tools/holiday.js';
import { registerPortalGroupTools } from './tools/portalGroup.js';
import { registerReaderGroupTools } from './tools/readerGroup.js';
import { registerThreatLevelTools } from './tools/threatLevel.js';
import { registerPartitionTools } from './tools/partition.js';
import { registerHardwareTools } from './tools/hardware.js';
import { registerAlarmTools } from './tools/alarm.js';
import { registerMiscTools } from './tools/misc.js';
import { registerUnlockWindowTools } from './tools/unlockWindow.js';
import { registerDailyUnlockWindowTools } from './tools/dailyUnlockWindow.js';
import { registerDatabaseTools } from './tools/database.js';
import { createReportDatabase } from './database.js';

/**
 * MCP server entrypoint. Registers every NetBox NBAPI tool on a stdio
 * transport and handles graceful shutdown (Logout on SIGINT/SIGTERM).
 *
 * Registration is gated per R1/R2: with NETBOX_ENABLE_WRITES unset/falsy,
 * only the read-only tool surface is registered — 52 tools (the 50-tool
 * read-only surface from specs/archive/nbapi-v2-full-conformance.md plus the
 * always-registered `get_guide` and `search_access_history`). With
 * NETBOX_ENABLE_WRITES truthy the non-destructive write tools (including the
 * five composites `set_portals_state`, `schedule_unlock_window`,
 * `cancel_unlock_window`, `schedule_daily_unlock_window`,
 * `cancel_daily_unlock_window`) are also registered, for 100 tools, and with
 * NETBOX_ENABLE_DESTRUCTIVE as well the 15 destructive tools bring the total
 * to 115. `test/registration.test.ts` asserts all three counts against this
 * exact registration sequence. Setting NETBOX_DB_PASSWORD adds the 5 read-only
 * reporting-database tools to any of them.
 */

let config;
try {
  config = loadConfigFromEnv();
} catch (err) {
  if (err instanceof NetboxConfigError) {
    // One-line, actionable, no stack trace (R3 / C3).
    console.error(`s2-netbox-mcp: ${err.message}`);
    process.exit(1);
  }
  throw err;
}

const client = new NetboxClient(config);

const gate: ToolGateFlags = {
  writesEnabled: config.enableWrites,
  destructiveEnabled: config.enableDestructive,
};

const server = new McpServer({ name: 's2-netbox-mcp', version: SERVER_VERSION }, { instructions: buildInstructions(gate, config.database !== undefined) });

// check_connection wraps GetAPIVersion. It doesn't fit any one of the
// tool-category modules, so it is registered directly here alongside the
// rest of entrypoint wiring. Always registered (read-only).
server.tool(
  'check_connection',
  'Confirms the server can authenticate to the configured S2 NetBox controller and returns the NBAPI version string (wraps GetAPIVersion). No parameters required.',
  {},
  READ_ONLY_TOOL,
  async () => runNbapiTool(client, NBAPI_COMMANDS.GET_API_VERSION, {})
);

// get_guide, like check_connection, is always available regardless of gate
// (it makes no controller call at all) -- registered directly after
// check_connection and before every gated category module (R9).
registerGuideTool(server);

registerPersonTools(server, client, gate);
registerAccessLevelTools(server, client, gate);
registerPortalTools(server, client, gate);
registerEventsTools(server, client, gate);
registerTimeSpecTools(server, client, gate);
registerHolidayTools(server, client, gate);
registerPortalGroupTools(server, client, gate);
registerReaderGroupTools(server, client, gate);
registerThreatLevelTools(server, client, gate);
registerPartitionTools(server, client, gate);
registerHardwareTools(server, client, gate);
registerAlarmTools(server, client, gate);
registerMiscTools(server, client);
registerUnlockWindowTools(server, client, gate, {
  holidayGroups: config.unlockHolidayGroups,
  namePrefix: config.unlockNamePrefix,
});
registerDailyUnlockWindowTools(server, client, gate, {
  holidayGroup: config.dailyUnlockHolidayGroup,
  namePrefix: config.dailyUnlockNamePrefix,
});

if (config.database) registerDatabaseTools(server, createReportDatabase(config.database), config.baseUrl);

registerShutdownHandlers(client);

const transport = new StdioServerTransport();
await server.connect(transport);
