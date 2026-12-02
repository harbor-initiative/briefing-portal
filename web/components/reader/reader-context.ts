"use client";

import { createContext, useContext } from "react";
import type { Annotation } from "@/lib/annotations";

export type ReaderView = "original" | "reader";

export type ReaderContextValue = {
  canAnnotate: boolean;
  showAnchors: boolean;
  activeBlockId: string | null;
  annotations: Annotation[];
  openBlock: (blockId: string) => void;
};

const noop = () => {};

const FALLBACK: ReaderContextValue = {
  canAnnotate: false,
  showAnchors: true,
  activeBlockId: null,
  annotations: [],
  openBlock: noop,
};

export const ReaderContext = createContext<ReaderContextValue | null>(null);

export function useReaderContext(): ReaderContextValue {
  return useContext(ReaderContext) ?? FALLBACK;
}
