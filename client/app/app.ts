import type { ClassroomReport, QuestionStat } from '../../shared/classroom';
// Shared app context passed to every screen.
import type { Autopsy, LobbyState, Role, ServerMsg, StudentFeedback } from "../../shared/types";
import type { Conn, ConnStatus } from "./net";
import { h } from "./util";

export interface AppCtx {
  room: string;
  role: Role;
  name: string;
  you: string | null;
  lobby: LobbyState | null;
  autopsy: Autopsy | null;
  feedback?: StudentFeedback[];
  classroomReports?: Record<string, ClassroomReport>;
  classroomErrors?: Record<string, string>;
  classroomEmails?: Record<string, string>;
  /** Teacher only: live per-question aggregates for the current step (ServerMsg classroom.questionLive). */
  classroomQuestionLive?: QuestionStat[];
  token?: string;
  conn: Conn;
  status: ConnStatus;
  mock: boolean;
  /** claude-edu LessonEngine from the last edu match (glossary ✓ + quiz scores for the class report). */
  eduEngine?: unknown;
  /** PvP royale: eliminations seen during the match (autopsy fallback when the result has no elimination feed). */
  royaleLog?: import("./royale").Elim[];
  /** Re-run the router after a state change. */
  refresh(): void;
  /** Rename and reconnect (hello carries the name). */
  rename(name: string): void;
  /** Leave the room for good (frees the slot / passes ownership) and go home, or straight into a fresh room. */
  leave(opts?: { newRoom?: boolean }): void;
}

export interface Screen {
  el: HTMLElement;
  update?(app: AppCtx): void;
  onMsg?(m: ServerMsg, app: AppCtx): void;
  destroy(): void;
}

let toastBox: HTMLElement | null = null;
export function toast(msg: string, kind: "err" | "ok" | "info" = "info", ms = 3200) {
  if (!toastBox) {
    toastBox = h("div.toasts");
    document.body.append(toastBox);
  }
  const t = h(`div.toast.${kind}`, null, kind === "err" ? "ERR " : "$ ", msg);
  toastBox.append(t);
  setTimeout(() => t.classList.add("out"), ms);
  setTimeout(() => t.remove(), ms + 400);
}

export const isOwner = (app: AppCtx) => !!app.lobby && !!app.you && app.lobby.ownerId === app.you;
export const joinUrl = (room: string) => `${location.origin}/r/${room}`;

/** Full-screen terminal error with a way back to the landing page. */
export function fatalScreen(title: string, detail: string): HTMLElement {
  return h(
    "div.screen.fatal",
    { "data-testid": "fatal" },
    h(
      "div.term-window",
      null,
      h("div.term-title.err", null, h("span.dots", null, "● ● ●"), " gitzilla: error"),
      h(
        "div.term-body",
        null,
        h("div.red", null, `fatal: ${title}`),
        h("div.dim", null, detail),
        h("a.btn.btn-primary", { href: "/", "data-testid": "back-home" }, "$ cd ~  (back to start)"),
      ),
    ),
  );
}
