import { configureSettings, installSettings, placeSettingsButton } from './settings';
import { installLanguageUi } from '../i18n';
import { fatalScreen } from './app';
import { consumeAuthError } from './github';
import { createLanding, normalizeRoomCode } from './landing';
import { detectDevice } from './device';
import { h } from './util';

installLanguageUi();
const root = document.getElementById('app')!;
const params = new URLSearchParams(location.search);
const mock = params.has('mock');

function enterRoom(code: string) {
  void import('./room').then(module => module.enterRoom(code)).catch(() => {
    root.replaceChildren(fatalScreen("can't open this room", 'Reload and try again.'));
  });
}

function route() {
  root.innerHTML = "";
  const m = location.pathname.match(/^\/r\/([^/]+)\/?$/);
  if (m) {
    const code = normalizeRoomCode(decodeURIComponent(m[1]));
    if (code.length !== 4 || code !== m[1].toUpperCase()) {
      if (code.length === 4) {
        // e.g. /r/0v39 → /r/OVSB-style fix-ups: send them to the corrected code
        history.replaceState(null, "", `/r/${code}${location.search}`);
        return enterRoom(code);
      }
      return root.append(fatalScreen(`"${m[1]}" isn't a room code`, "room codes are 4 letters, like QXRT. check the link or the code on the big screen."));
    }
    return enterRoom(code);
  }
  if (/^\/demo\/?$/.test(location.pathname)) return void import("../demo/index.ts").then((m) => m.mountDemo(root));
  if (location.pathname !== "/") history.replaceState(null, "", "/" + location.search);
  showLanding();
}

function showLanding() {
  configureSettings({});
  const landing = createLanding({
    go(room) {
      landing.destroy();
      history.pushState(null, "", `/r/${room}${location.search}`);
      route();
    },
    mock,
  });
  root.append(landing.el);
  placeSettingsButton(landing.el);
}

// rooms hold a live socket; simplest correct back/forward is a fresh load
addEventListener("popstate", () => location.reload());
consumeAuthError();
// phones play in portrait; a sideways phone gets a full-screen guard (the game keeps running underneath)
document.body.append(h("div.rotate-guard", null, h("div.rg-phone"), h("div", null, "ROTATE TO PORTRAIT ↻"), h("div.rg-sub", null, "gitzilla is played with the phone upright")));
void detectDevice().then(() => { installSettings(); route(); });
