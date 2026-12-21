import assert from "node:assert/strict";
import test from "node:test";

import { memoizeReads, withReadScope } from "../app/db/readScope.js";

class Repository {
  #calls = 0;
  calls() {
    return this.#calls;
  }
  async listAccounts(workspaceId) {
    this.#calls += 1;
    return [{ id: "a", workspaceId }];
  }
  async rename(name) {
    this.#calls += 1;
    return name;
  }
}

test("identical reads in one scope share a query and private fields still work", async () => {
  const repository = new Repository();
  const reads = memoizeReads(repository, ["listAccounts"]);
  await withReadScope(async () => {
    const [first, second] = await Promise.all([
      reads.listAccounts("shared"),
      reads.listAccounts("shared"),
    ]);
    assert.deepEqual(first, second);
    assert.equal(repository.calls(), 1);
    await reads.listAccounts("other");
    assert.equal(repository.calls(), 2);
  });
  await withReadScope(() => reads.listAccounts("shared"));
  assert.equal(repository.calls(), 3, "a new scope reads again");
  await reads.listAccounts("shared");
  assert.equal(repository.calls(), 4, "outside a scope calls pass through");
  assert.ok(reads instanceof Repository);
});

test("callers get their own copies and writes are never cached", async () => {
  const repository = new Repository();
  const reads = memoizeReads(repository, ["listAccounts"]);
  await withReadScope(async () => {
    const first = await reads.listAccounts("shared");
    first[0].id = "mutated";
    first.push({ id: "extra" });
    const second = await reads.listAccounts("shared");
    assert.deepEqual(second, [{ id: "a", workspaceId: "shared" }]);
    await reads.rename("x");
    await reads.rename("x");
    assert.equal(repository.calls(), 3);
  });
});
