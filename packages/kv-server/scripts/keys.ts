import { ApiKeys } from "../src/api-keys";

async function main() {
  const keys = new ApiKeys(process.env.KV_API_KEY_DIR ?? "");
  const [action, id, role, ttl] = process.argv.slice(2);
  if (action === "issue" && id && role && ttl)
    return keys.issue(id, role, Number(ttl));
  if (action === "list") return keys.list();
  if (action === "revoke" && id) {
    await keys.revoke(id);
    return { revoked: id };
  }
  throw new Error(
    "Expected issue <subject> <role> <seconds>, list or revoke <id>",
  );
}

main()
  .then((result) => console.log(JSON.stringify(result)))
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
