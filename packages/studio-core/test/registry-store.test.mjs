// The in-memory store of the tests keeps the contract that ST-102's must keep.
import { contentStoreContract } from "./support/content-store-contract.mjs";
import { memoryStore } from "./support/memory-store.mjs";

contentStoreContract("in memory", () => {
  const store = memoryStore();
  const damage = (ref) => {
    const name = `${ref.kind} ${ref.digest}`;
    const bytes = Buffer.from(store.content.get(name));
    bytes[0] ^= 1;
    store.content.set(name, bytes);
  };
  return { store, damage };
});
