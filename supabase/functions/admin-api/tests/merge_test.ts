import { assertEquals } from "jsr:@std/assert@1";
import { buildPayload } from "../lib/merge.ts";

const NOW = new Date("2026-07-24T12:00:00Z");

Deno.test("buildPayload labels progress with its population", () => {
  const out = buildPayload("28d", { registeredUsers: 3, pages: [] }, NOW) as any;
  assertEquals(out.progress.population, "signed-in users only");
  assertEquals(out.progress.registeredUsers, 3);
});

Deno.test("buildPayload records the range and timestamp", () => {
  const out = buildPayload("7d", { registeredUsers: 0, pages: [] }, NOW) as any;
  assertEquals(out.range, "7d");
  assertEquals(out.generatedAt, "2026-07-24T12:00:00.000Z");
});

Deno.test("buildPayload carries no Google Analytics section", () => {
  const out = buildPayload("28d", { registeredUsers: 0, pages: [] }, NOW) as any;
  assertEquals("ga4" in out, false);
});
