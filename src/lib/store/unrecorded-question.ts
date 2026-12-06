"use client";

import { create } from "zustand";

/** A locked note a folder's unlock left for the person, named as the vault reads it. */
export type UnrecordedNote = { noteId: string; name: string };

export type UnrecordedQuestion = {
  id: number;
  folderName: string;
  notes: UnrecordedNote[];
  resolve: (chosen: string[]) => void;
};

type State = {
  question: UnrecordedQuestion | null;
  /**
   * Asks which of the notes a folder's unlock left locked for having no
   * record (vault/cascade unlockUnrecorded) to unlock after all. Resolves
   * with those chosen: none when the person keeps them locked.
   */
  ask: (folderName: string, notes: UnrecordedNote[]) => Promise<string[]>;
  answer: (chosen: string[]) => void;
};

let nextId = 1;

export const useUnrecordedQuestion = create<State>((set, get) => ({
  question: null,
  ask: (folderName, notes) =>
    new Promise<string[]>((resolve) => {
      // One at a time: an earlier one still up is answered "none".
      get().question?.resolve([]);
      set({ question: { id: nextId++, folderName, notes, resolve } });
    }),
  answer: (chosen) => {
    const { question } = get();
    if (!question) return;
    set({ question: null });
    question.resolve(chosen);
  },
}));
