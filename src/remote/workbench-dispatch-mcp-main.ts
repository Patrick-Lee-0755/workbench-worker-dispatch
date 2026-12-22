import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createWorkbenchDispatchMcp } from "./workbench-dispatch-mcp.js";

const server = createWorkbenchDispatchMcp();
await server.connect(new StdioServerTransport());
