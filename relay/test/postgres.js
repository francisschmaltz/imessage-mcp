import { randomBytes } from "node:crypto";
import pg from "pg";

const databaseUrl = process.env.TEST_DATABASE_URL;

export const databaseTest = {
  skip: databaseUrl ? false : "Set TEST_DATABASE_URL to a disposable PostgreSQL database.",
};

export async function testDatabase(t) {
  const schema = `relay_test_${randomBytes(12).toString("hex")}`;
  const pools = [];
  const options = { connectionString: databaseUrl, connectionTimeoutMillis: 5_000, statement_timeout: 10_000 };
  const admin = new pg.Pool(options);
  t.after(async () => {
    try {
      await Promise.all(pools.map(pool => pool.end()));
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);

  return {
    newPool() {
      const pool = new pg.Pool({ ...options, options: `-c search_path=${schema}` });
      const end = pool.end.bind(pool);
      let closing;
      pool.end = () => closing ??= end();
      pools.push(pool);
      return pool;
    },
  };
}
