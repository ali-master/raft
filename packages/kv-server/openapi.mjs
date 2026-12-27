import { writeFileSync } from "node:fs";
import process from "node:process";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import { SwaggerModule } from "@nestjs/swagger";

import { AppModule, SwaggerConfigFactory } from "@usex/raft-kv-server";

async function generate() {
  const app = await NestFactory.create(AppModule, new FastifyAdapter(), {
    logger: false,
  });
  try {
    await app.init();
    const spec = SwaggerModule.createDocument(
      app,
      SwaggerConfigFactory.createDocumentConfig(),
    );
    if (!spec.paths["/kv/{key}"]) throw new Error("Missing KV routes");
    writeFileSync(process.argv[2], JSON.stringify(spec));
  } finally {
    await app.close();
  }
}

generate().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
