"use client";

import { useState } from "react";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { type UnrecordedQuestion, useUnrecordedQuestion } from "@/lib/store/unrecorded-question";

/**
 * After a folder's unlock: the notes in it whose own sealed record does not
 * say this folder's lock kept them locked (locked before such records were
 * kept), named, for the person to unlock only those they know to be the
 * folder's. None is chosen to begin with: a note put there by someone else
 * is seen, not unlocked with the rest by a tap.
 */
export function UnrecordedDialog() {
  const question = useUnrecordedQuestion((s) => s.question);
  // Keyed per question, so nothing chosen for one is left for the next.
  return question ? <UnrecordedPrompt key={question.id} question={question} /> : null;
}

function UnrecordedPrompt({ question }: { question: UnrecordedQuestion }) {
  const answer = useUnrecordedQuestion((s) => s.answer);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const all = chosen.size === question.notes.length;
  const toggle = (noteId: string) =>
    setChosen((now) => {
      const next = new Set(now);
      if (next.has(noteId)) next.delete(noteId);
      else next.add(noteId);
      return next;
    });

  return (
    <AlertDialog open onOpenChange={(open) => !open && answer([])}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>ロックを外すメモを選んでください</AlertDialogTitle>
          <AlertDialogDescription>
            フォルダ「{question.folderName}
            」の次のメモは、以前にロックしたため、このフォルダのロックで守られていたという記録がありません。このフォルダのメモだと確かめられたものだけ選んでください。選ばなかったメモは、ロックしたままです。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="max-h-64 overflow-y-auto rounded-md border">
          <ul className="divide-y">
            {question.notes.map((note) => (
              <li key={note.noteId}>
                <label className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-4"
                    checked={chosen.has(note.noteId)}
                    onChange={() => toggle(note.noteId)}
                  />
                  <span className="min-w-0 truncate">{note.name}</span>
                </label>
              </li>
            ))}
          </ul>
        </div>
        {question.notes.length > 1 ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="self-start"
            onClick={() =>
              setChosen(all ? new Set() : new Set(question.notes.map((note) => note.noteId)))
            }
          >
            {all ? "選択をすべて外す" : "すべて選ぶ"}
          </Button>
        ) : null}
        <AlertDialogFooter>
          <Button type="button" variant="outline" onClick={() => answer([])}>
            ロックしたままにする
          </Button>
          <Button
            type="button"
            disabled={chosen.size === 0}
            onClick={() =>
              answer(question.notes.flatMap((n) => (chosen.has(n.noteId) ? [n.noteId] : [])))
            }
          >
            {chosen.size > 0
              ? `選んだメモのロックを外す（${chosen.size}）`
              : "選んだメモのロックを外す"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
