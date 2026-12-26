#!/usr/bin/env node
import process from "node:process";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Observatory } from "@usex/raft-cli";
import { createServer } from "./index.js";
const server = createServer(
  new Observatory(process.env.RAFT_URL),
  process.env.RAFT_MCP_ALLOW?.split(","),
);
void server.connect(new StdioServerTransport()).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
