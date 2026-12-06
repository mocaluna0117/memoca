"use client";

import { useConvex } from "convex/react";
import { useMemo } from "react";
import { db } from "@/lib/db";
import { useFolders } from "@/lib/hooks/data";
import { createNote, moveFolder, moveNote } from "@/lib/sync/mutations";
import { subtreeIds } from "@/lib/tree";
import { lockCoverage, planFolderLock } from "@/lib/vault/model";
import { toast } from "sonner";
import { useSyncEngine } from "@/components/providers/sync-provider";
import { vault } from "@/lib/crypto/vault";
import { requestVault } from "@/lib/store/vault-gate";
import { useLockProgress } from "@/lib/store/lock-progress";
import type { Folder, Note } from "@/lib/types";
import {
  type CascadeResult,
  type LockReport,
  changeNote,
  lockFolder,
  resumeUnlockJob,
  unlockFolder,
  unlockUnrecorded,
} from "@/lib/vault/cascade";
import { decryptTitle } from "@/lib/hooks/use-decrypted";
import { noteName } from "@/lib/note-name";
import { type UnrecordedNote, useUnrecordedQuestion } from "@/lib/store/unrecorded-question";
import { intendLocks } from "@/lib/vault/lock-intents";

const OFFLINE_LOCK = "オフラインのため、いまはロックできません。インターネットに接続してから、もう一度お試しください。";
const OFFLINE_UNLOCK =
  "オフラインのため、いまはロックを外せません。インターネットに接続してから、もう一度お試しください。";
const INTERRUPTED = "金庫が閉じたため中断しました。金庫を開くと続きから再開します。";

/**
 * Added to a lock's message when images copied in from other notes are still
 * readable where they are: the lock went through, but not all of it is sealed.
 */
export function copiesLeftNotice(count: number, oneNote: boolean): string {
  return `ただし、ほかのメモからコピーした画像 ${count} 件は、まだ${oneNote ? "このメモ用に" : ""}暗号化できていません。容量やネットワークが整いしだい、自動で暗号化します。`;
}

/** Says a lock is done, and what it could not seal yet. */
function sayLocked(message: string, report: LockReport, oneNote: boolean, id?: string | number) {
  const options = id === undefined ? {} : { id };
  if (report.copiesLeft > 0) {
    toast.warning(`${message}。${copiesLeftNotice(report.copiesLeft, oneNote)}`, options);
  } else {
    toast.success(message, options);
  }
}

const moveFailure = (cause: unknown) =>
  cause instanceof Error && cause.message === "vaultClosed"
    ? "金庫が閉じたため、移動しませんでした。もう一度お試しください。"
    : "オフラインのため、いまは移動してロックできません。インターネットに接続してから、もう一度お試しください。";

/**
 * Locking and unlocking notes and folders, from any menu.
 *
 * Each action asks the prompt first, straight from the tap (so Face ID can
 * start inside it), then does the work with the vault held open, then says
 * exactly what happened, including when only part of it could be done.
 */
export function useLockActions() {
  const client = useConvex();
  const engine = useSyncEngine();
  const start = useLockProgress((s) => s.start);
  const end = useLockProgress((s) => s.end);
  // Known before any tap, so the prompt can be asked for inside it.
  const folders = useFolders();

  return useMemo(() => {
    const coverage = lockCoverage(folders);
    const nameOf = (folderId: string | null | undefined) =>
      folders.find((f) => f.folderId === folderId)?.name ?? "ロックされたフォルダ";
    /** The locked folder a place is under, if any. */
    const cover = (folderId: string | null) => (folderId !== null ? (coverage.get(folderId) ?? null) : null);

    /**
     * Locks notes one by one, for the lock of `folder`, where they are going;
     * true only if every one of them is locked. Says how far it got.
     */
    const lockAll = async (
      noteIds: string[],
      folder: string,
      report: LockReport,
      onLocked?: (done: number) => void,
    ) => {
      const release = vault.hold();
      try {
        // All of them before the first: those not reached when it stops are
        // finished by the repair pass, for this folder's lock.
        await intendLocks(noteIds, folder);
        for (const [index, noteId] of noteIds.entries()) {
          const reason = await changeNote(client, engine(), noteId, "lock", "folder", report, {
            lock: folder,
          });
          if (reason !== null) return false;
          onLocked?.(index + 1);
        }
        return true;
      } finally {
        release();
      }
    };

    const reportLock = (name: string, result: CascadeResult, id: string | number) => {
      if (result.failed) {
        toast.error("ロックできませんでした。もう一度お試しください。", { id });
      } else if (result.aborted) {
        toast.error(result.aborted === "offline" ? OFFLINE_LOCK : INTERRUPTED, { id });
      } else if (result.pending.length > 0) {
        toast.warning(
          `${result.done} 件をロックしました。残りの ${result.pending.length} 件は、同期が終わりしだい自動でロックします。`,
          { id },
        );
      } else {
        sayLocked(
          result.total > 0
            ? `フォルダ「${name}」をロックしました（メモ ${result.total} 件）`
            : `フォルダ「${name}」をロックしました`,
          { copiesLeft: result.copiesLeft ?? 0 },
          false,
          id,
        );
      }
    };

    const reportUnlock = (
      name: string,
      result: CascadeResult,
      id: string | number,
      folderId: string,
      done = result.total > 0
        ? `フォルダ「${name}」のロックを外しました（メモ ${result.total} 件）`
        : `フォルダ「${name}」のロックを外しました`,
    ) => {
      const kept = result.kept
        ? { description: `個別にロックしたメモなど ${result.kept} 件は、ロックしたままです。` }
        : {};
      if (result.failed === "relocked") {
        toast.error(`フォルダ「${name}」がまたロックされているため、ロックを外しませんでした。`, { id });
      } else if (result.failed) {
        toast.error("ロックを外せませんでした。もう一度お試しください。", { id });
      } else if (result.aborted) {
        toast.error(result.aborted === "offline" ? OFFLINE_UNLOCK : INTERRUPTED, { id });
      } else if (result.pending.length > 0) {
        toast.warning(
          `${result.pending.length} 件のメモのロックを外せませんでした。ロックしたままになっています。`,
          {
            id,
            action: {
              label: "続ける",
              onClick: () => {
                void resumeUnlockJob(client, engine()).then((again) => {
                  if (again && again.pending.length === 0) toast.success(`フォルダ「${name}」のロックを外しました`);
                  if (again?.asks?.length) void askUnrecorded(again.asks);
                });
              },
            },
          },
        );
      } else {
        toast.success(done, { id, ...kept });
      }
    };

    /**
     * The notes a folder's unlock left locked for having no record of its
     * lock (vault/cascade unlockUnrecorded): named for the person, and
     * unlocked only those they choose.
     */
    const decideUnrecorded = async (folderId: string, name: string, noteIds: string[]) => {
      if (!vault.isUnlocked) {
        const answer = await requestVault({ kind: "open", from: "general" });
        if (!answer.ok) return;
      }
      const named: UnrecordedNote[] = [];
      for (const note of await db().notes.bulkGet(noteIds)) {
        if (!note?.locked) continue;
        const title = await decryptTitle(note).catch(() => null);
        named.push({ noteId: note.noteId, name: noteName(title, null).text });
      }
      if (named.length === 0) return;
      const chosen = await useUnrecordedQuestion.getState().ask(name, named);
      if (chosen.length === 0) return;
      const doing = `メモのロックを外しています…`;
      const id = toast.loading(doing);
      start(folderId);
      try {
        const result = await unlockUnrecorded(client, engine(), folderId, chosen, (done, total) => {
          if (total > 1) toast.loading(`${doing}（${done} / ${total}）`, { id });
        });
        reportUnlock(name, result, id, folderId, `選んだメモ ${result.total} 件のロックを外しました`);
      } catch {
        toast.error("ロックを外せませんでした。インターネット接続を確認して、もう一度お試しください。", { id });
      } finally {
        end(folderId);
      }
    };
    /** For each folder an unlock taken up again finished, the notes it left for the person. */
    const askUnrecorded = async (asks: { folderId: string; noteIds: string[] }[]) => {
      for (const ask of asks) {
        // One that cannot be asked about (a title that will not open, the
        // prompt gone) does not keep the next from being asked.
        try {
          await decideUnrecorded(ask.folderId, nameOf(ask.folderId), ask.noteIds);
        } catch {
          toast.error("ロックを外すメモを選べませんでした。ロックを外したいメモは、メモごとに外せます。");
        }
      }
    };

    return {
      askUnrecorded,
      /**
       * A new note in a folder. In a locked folder it is encrypted from the
       * start, which needs the vault, so the prompt comes first. Returns null
       * when the prompt was closed.
       */
      createNoteIn: async (folderId: string | null): Promise<string | null> => {
        const covering = cover(folderId);
        if (covering && !vault.isUnlocked) {
          const answer = await requestVault(
            { kind: "createInLocked", name: nameOf(folderId) },
            { gesture: true },
          );
          if (!answer.ok) return null;
        }
        try {
          return await createNote({ folderId });
        } catch {
          toast.error("メモを作成できませんでした。金庫を開いてから、もう一度お試しください。");
          return null;
        }
      },

      /**
       * Moves a note. Into a locked folder, a plaintext note is locked first
       * and moved only once that has worked, so it is never plaintext there.
       */
      moveNoteTo: async (note: Note, folderId: string | null, returnFocus?: HTMLElement | null) => {
        const into = cover(folderId);
        const from = cover(note.folderId);
        if (!into || note.locked) {
          await moveNote(note.noteId, folderId);
          toast.success(note.locked && from && !into ? "移動しました。メモのロックはそのままです。" : "移動しました");
          return true;
        }
        const answer = await requestVault({ kind: "moveIntoLocked", name: nameOf(folderId) }, { returnFocus });
        if (!answer.ok) return false;
        const report: LockReport = { copiesLeft: 0 };
        try {
          if (!(await lockAll([note.noteId], into, report))) {
            toast.error("ロックできなかったメモがあるため、移動しませんでした。もう一度お試しください。");
            return false;
          }
        } catch (cause) {
          toast.error(moveFailure(cause));
          return false;
        }
        await moveNote(note.noteId, folderId);
        sayLocked("移動してロックしました", report, true);
        return true;
      },

      /**
       * Moves notes, as moveNoteTo does one: those already there left as
       * they are, the vault asked for once for all of them, and none moved
       * unless every plaintext one going into a locked folder is locked.
       * In their order: each goes first in the folder, so the last one first.
       * Whether they were moved.
       */
      moveNotesTo: async (notes: Note[], folderId: string | null, returnFocus?: HTMLElement | null) => {
        const moving = notes.filter((note) => note.folderId !== folderId);
        if (moving.length === 0) return false;
        const into = cover(folderId);
        const count = `${moving.length} 件のメモを`;
        const moveAll = async () => {
          for (const note of [...moving].reverse()) await moveNote(note.noteId, folderId);
        };
        if (!into || moving.every((note) => note.locked)) {
          await moveAll();
          const keptLocked = !into && moving.some((note) => note.locked && cover(note.folderId));
          toast.success(
            keptLocked ? `${count}移動しました。ロックされていたメモは、ロックされたままです。` : `${count}移動しました`,
          );
          return true;
        }
        const answer = await requestVault(
          {
            kind: "moveIntoLocked",
            name: nameOf(folderId),
            notes: moving.length,
            toLock: moving.filter((note) => !note.locked).length,
          },
          { returnFocus },
        );
        if (!answer.ok) return false;
        // As they are now, not when they were chosen: one may have been
        // locked, or its lock taken off, on another device meanwhile.
        const now = await db().notes.bulkGet(moving.map((note) => note.noteId));
        const plain = now.flatMap((note) => (note && !note.locked ? [note.noteId] : []));
        const report: LockReport = { copiesLeft: 0 };
        const id = toast.loading(`メモをロックしています…（0 / ${plain.length}）`);
        let done = 0;
        const progress = (locked: number) => {
          done = locked;
          toast.loading(`メモをロックしています…（${locked} / ${plain.length}）`, { id });
        };
        /** Where those locked before it stopped are: left, locked, where they were. */
        const leftLocked = () =>
          done > 0 ? `途中までロックしたメモ ${done} 件は、ロックしたまま元のフォルダにあります。` : "";
        try {
          if (!(await lockAll(plain, into, report, progress))) {
            toast.error(
              `ロックできなかったメモがあるため、移動しませんでした。${leftLocked()}もう一度お試しください。`,
              { id },
            );
            return false;
          }
        } catch (cause) {
          toast.error(`${moveFailure(cause)}${leftLocked()}`, { id });
          return false;
        }
        await moveAll();
        sayLocked(`${count}移動してロックしました`, report, false, id);
        return true;
      },

      /**
       * Moves a folder. Into a locked folder, its plaintext notes are locked
       * first, and the folder moves only once all of them are.
       */
      moveFolderTo: async (folderId: string, parentId: string | null, sortKey?: string) => {
        const into = cover(parentId);
        const from = cover(folderId);
        if (!into || into === from) {
          await moveFolder(folderId, parentId, sortKey);
          if (from && !into) {
            const inside = new Set(subtreeIds(folders, folderId));
            const lockedInside = await db()
              .notes.filter((n) => n.locked && n.folderId !== null && inside.has(n.folderId))
              .count();
            if (lockedInside > 0) toast("移動しました。中のメモはロックされたままです。");
          }
          return;
        }
        const plan = planFolderLock(folderId, await db().folders.toArray(), await db().notes.toArray());
        const report: LockReport = { copiesLeft: 0 };
        if (plan.length > 0) {
          const answer = await requestVault({
            kind: "moveIntoLocked",
            name: nameOf(parentId),
            folder: nameOf(folderId),
            count: plan.length,
          });
          if (!answer.ok) return;
          try {
            if (!(await lockAll(plan, into, report))) {
              toast.error("ロックできなかったメモがあるため、移動しませんでした。もう一度お試しください。");
              return;
            }
          } catch (cause) {
            toast.error(moveFailure(cause));
            return;
          }
        }
        await moveFolder(folderId, parentId, sortKey);
        if (plan.length > 0) sayLocked("移動してロックしました", report, false);
      },

      toggleFolderLock: async (folder: Folder, returnFocus?: HTMLElement | null) => {
        const locking = !folder.locked;
        const name = folder.name ?? "ロックされたフォルダ";
        const answer = await requestVault(
          locking
            ? { kind: "lockFolder", folderId: folder.folderId, name }
            : { kind: "unlockFolder", folderId: folder.folderId, name },
          { returnFocus },
        );
        if (!answer.ok) return;

        const doing = locking
          ? `フォルダ「${name}」をロックしています…`
          : `フォルダ「${name}」のロックを外しています…`;
        const id = toast.loading(doing);
        start(folder.folderId);
        const progress = (done: number, total: number) => {
          if (total > 1) toast.loading(`${doing}（${done} / ${total}）`, { id });
        };
        let unrecorded: string[] = [];
        try {
          if (locking) {
            reportLock(name, await lockFolder(client, engine(), folder.folderId, progress), id);
          } else {
            const result = await unlockFolder(client, engine(), folder.folderId, progress);
            reportUnlock(name, result, id, folder.folderId);
            unrecorded = result.unrecorded ?? [];
          }
        } catch {
          // Nothing may leave the "in progress" message spinning.
          toast.error(
            locking
              ? "ロックできませんでした。インターネット接続を確認して、もう一度お試しください。"
              : "ロックを外せませんでした。インターネット接続を確認して、もう一度お試しください。",
            { id },
          );
        } finally {
          end(folder.folderId);
        }
        if (unrecorded.length > 0) await decideUnrecorded(folder.folderId, name, unrecorded);
      },

      toggleNoteLock: async (note: Note, title: string | null, returnFocus?: HTMLElement | null) => {
        const removing = note.locked;
        // Asked straight from the tap, with nothing awaited first, so the
        // prompt can start Face ID / Touch ID inside it.
        const answer = await requestVault(
          removing ? { kind: "unlockNote", title } : { kind: "lockNote", title },
          { gesture: true, returnFocus },
        );
        if (!answer.ok) return;
        const release = vault.hold();
        const report: LockReport = { copiesLeft: 0 };
        try {
          const reason = await changeNote(
            client,
            engine(),
            note.noteId,
            removing ? "unlock" : "lock",
            "note",
            report,
          );
          if (reason === null) {
            // Locked, but an image copied in from another note could not be
            // given its own encrypted copy yet: say so, not just "done".
            sayLocked(removing ? "メモのロックを外しました" : "メモをロックしました", report, true);
          } else if (reason === "heldUnlock") {
            // Unlocked elsewhere with no proof it was the person's: the note says what to do.
            toast.error(
              "このメモは、ほかの端末でロックが外されたと届いていますが、外したのがご自身か確かめられませんでした。メモの上の案内から、受け入れるかどうかを選んでください。",
            );
          } else if (reason === "behind" || reason === "unsent") {
            toast.error(
              removing
                ? "同期が終わらないため、ロックを外せませんでした。インターネット接続を確認して、もう一度お試しください。"
                : "同期が終わらないため、ロックできませんでした。インターネット接続を確認して、もう一度お試しください。",
            );
          } else {
            toast.error(
              removing
                ? "ロックを外せませんでした。もう一度お試しください。"
                : "ロックできませんでした。もう一度お試しください。",
            );
          }
        } catch (cause) {
          const offline = cause instanceof Error && cause.message === "offline";
          toast.error(
            offline
              ? removing
                ? OFFLINE_UNLOCK
                : OFFLINE_LOCK
              : cause instanceof Error && cause.message === "vaultClosed"
                ? "金庫が閉じたため中断しました。もう一度お試しください。"
                : removing
                  ? "ロックを外せませんでした。インターネット接続を確認して、もう一度お試しください。"
                  : "ロックできませんでした。インターネット接続を確認して、もう一度お試しください。",
          );
        } finally {
          release();
        }
      },
    };
  }, [client, engine, start, end, folders]);
}
