import "fake-indexeddb/auto";
import { beforeEach, describe, expect, test } from "vitest";
import { db, resetLocalData } from "@/lib/db";
import { createFolder, setFolderPinned } from "@/lib/sync/mutations";
import { buildTree } from "@/lib/tree";

describe("a pinned folder", () => {
  beforeEach(async () => {
    await resetLocalData();
  });

  const names = async (parentId: string | null = null) => {
    const tree = buildTree(await db().folders.toArray());
    const level = parentId === null ? tree : findChildren(tree, parentId);
    return level.map((node) => node.name);
  };
  const findChildren = (nodes: ReturnType<typeof buildTree>, id: string): ReturnType<typeof buildTree> => {
    for (const node of nodes) {
      if (node.folderId === id) return node.children;
      const found = findChildren(node.children, id);
      if (found.length > 0) return found;
    }
    return [];
  };

  test("is shown above its siblings, in its own order among the pinned; unpinned, back in its place", async () => {
    const a = await createFolder({ parentId: null, name: "A" });
    await createFolder({ parentId: null, name: "B" });
    const c = await createFolder({ parentId: null, name: "C" });
    expect(await names()).toEqual(["A", "B", "C"]);

    await setFolderPinned(c, true);
    await setFolderPinned(a, true);
    expect(await names()).toEqual(["A", "C", "B"]);
    await setFolderPinned(a, false);
    expect(await names()).toEqual(["C", "A", "B"]);
  });

  test("inside another, above its siblings there", async () => {
    const parent = await createFolder({ parentId: null, name: "親" });
    await createFolder({ parentId: parent, name: "一" });
    const two = await createFolder({ parentId: parent, name: "二" });
    await setFolderPinned(two, true);
    expect(await names(parent)).toEqual(["二", "一"]);
  });

  test("is sent to the server on a stamp of its own, once for each change", async () => {
    const folder = await createFolder({ parentId: null, name: "仕事" });
    await db().outbox.clear();
    await setFolderPinned(folder, true);
    await setFolderPinned(folder, true);
    const ops = await db().outbox.toArray();
    expect(ops).toHaveLength(1);
    expect(ops[0]!.payload).toMatchObject({ kind: "folder", folderId: folder, pin: { pinned: true } });
    expect((await db().folders.get(folder))?.ts.pin).toBeDefined();
  });
});
