import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/http/app.js";
import { ValidationError } from "../src/domain/errors.js";
import { BankerPaymentService } from "../src/services/bankerPaymentService.js";
import { UserService } from "../src/services/userService.js";
import { freshDb, type TestContext } from "./helpers/db.js";

let ctx: TestContext;
let service: BankerPaymentService;
let users: UserService;

beforeEach(async () => {
  ctx = await freshDb();
  service = new BankerPaymentService(ctx.db);
  users = new UserService(ctx.db);
});

afterEach(async () => {
  await ctx.db.close();
});

async function journalCounts(): Promise<{ entries: number; lines: number }> {
  const entries = await ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM journal_entries");
  const lines = await ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM journal_entry_lines");
  return { entries: Number(entries?.n ?? 0), lines: Number(lines?.n ?? 0) };
}

describe("BankerPaymentService", { timeout: 30_000 }, () => {
  it("records, lists and deletes without touching the ledger", async () => {
    const before = await journalCounts();

    const paid = await service.create({
      direction: "DONE",
      date: "2026-12-01",
      counterparty: "  Ali Traders ",
      amount: 1250.555,
      notes: "December settlement",
      createdBy: 1,
    });
    expect(paid.direction).toBe("DONE");
    expect(paid.counterparty).toBe("Ali Traders");
    expect(paid.amount).toBe(1250.56);

    const received = await service.create({
      direction: "RECEIVED",
      date: "2026-12-02",
      counterparty: "Cash sale",
      amount: 500,
    });

    const rows = await service.list();
    expect(rows.map((row) => row.id)).toEqual([received.id, paid.id]);
    expect(await journalCounts()).toEqual(before);

    await service.delete(paid.id);
    expect((await service.list()).map((row) => row.id)).toEqual([received.id]);
    expect(await journalCounts()).toEqual(before);
  });

  it("rejects an empty counterparty, a bad date and a non-positive amount", async () => {
    const base = {
      direction: "DONE" as const,
      date: "2026-12-01",
      counterparty: "Ali",
      amount: 10,
    };
    await expect(service.create({ ...base, counterparty: "  " })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(service.create({ ...base, date: "2026-02-30" })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(service.create({ ...base, amount: 0 })).rejects.toBeInstanceOf(ValidationError);
  });

  it("confines a Banker session to the banker endpoints", async () => {
    await users.create({
      username: "banker1",
      fullName: "Banker One",
      password: "secret123",
      roleName: "Banker",
    });

    let server: Server | null = createApp(ctx.db).listen(0);
    await new Promise<void>((resolve) => server!.once("listening", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const login = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "banker1", password: "secret123" }),
      });
      expect(login.status).toBe(200);
      const { token } = (await login.json()) as { token: string };
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

      expect((await fetch(`${baseUrl}/api/dashboard`, { headers })).status).toBe(403);

      const created = await fetch(`${baseUrl}/api/banker-payments`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          direction: "RECEIVED",
          date: "2026-12-03",
          counterparty: "Walk-in customer",
          amount: 99.5,
        }),
      });
      expect(created.status).toBe(201);

      const list = await fetch(`${baseUrl}/api/banker-payments`, { headers });
      expect(list.status).toBe(200);
      expect(((await list.json()) as unknown[]).length).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });
});
