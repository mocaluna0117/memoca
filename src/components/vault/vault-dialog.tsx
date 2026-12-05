"use client";

import { useLiveQuery } from "dexie-react-hooks";
import { useMutation } from "convex/react";
import { Fingerprint, KeyRound, Loader2 } from "lucide-react";
import { useEffect, useReducer, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "@convex/_generated/api";
import { PasskeyEnrollSteps } from "@/components/vault/passkey-enroll";
import { PasswordInput } from "@/components/vault/password-input";
import { RecoveryKeyView, recordKeptKey } from "@/components/vault/recovery-key-view";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  PasskeyCancelledError,
  PasskeyNeedsRetryError,
  PrfUnsupportedError,
  startPasskey,
} from "@/lib/crypto/passkey";
import { unlockMethodName, withMethod } from "@/lib/crypto/platform";
import { DEFAULT_ARGON, wipe } from "@/lib/crypto/primitives";
import {
  RECOVERY_FORMAT,
  RECOVERY_KEY_LENGTH,
  formatRecoveryKey,
  parseRecoveryKey,
  recoveryKeyCharacters,
} from "@/lib/crypto/recovery-key";
import {
  openVaultRaw,
  rewrapPasswordFromRaw,
  setUpVault,
  unlockWithPassword,
  unlockWithPrf,
  unlockWithRecoveryKey,
} from "@/lib/crypto/vault";
import { db, getMeta, setMeta } from "@/lib/db";
import { META } from "@/lib/db/meta";
import { useMediaQuery } from "@/lib/hooks/use-client-value";
import { useVaultUnlocked } from "@/lib/hooks/use-decrypted";
import { useKeyboardInset } from "@/lib/hooks/use-keyboard-inset";
import { useOnline } from "@/lib/hooks/use-online";
import { t } from "@/lib/i18n/ja";
import { type AutoPasskey, type VaultRequest, useVaultGate } from "@/lib/store/vault-gate";
import { planFolderLock, planFolderUnlock } from "@/lib/vault/model";
import { cn } from "@/lib/utils";
import {
  type GateContext,
  type GateView,
  dismissResult,
  gateReducer,
  holdsOpen,
  startGate,
} from "@/lib/vault/gate-machine";
import {
  localPasskeyIds,
  rememberLocalPasskey,
  useLocalPasskeyIds,
  usePlatformPasskey,
} from "@/lib/vault/local-passkeys";
import {
  type VaultPurpose,
  creationLead,
  needsServer,
  passkeyAction,
  purposeCopy,
} from "@/lib/vault/purpose";
import { useVaultRecord } from "@/lib/vault/record";
import {
  DeviceUnlockCancelled,
  deviceUnlockLabel,
  enrollDeviceUnlock,
  unlockWithDeviceCheck,
  useDeviceUnlock,
} from "@/lib/vault/device-unlock";

const MIN_PASSWORD = 8;

/**
 * Why a vault's record was refused before any password was tried against it,
 * said as such: not a wrong password. Null for anything else.
 */
function refusedRecord(cause: unknown): string | null {
  const name = (cause as { name?: string } | null)?.name;
  if (name === "VaultKeyChangedError") {
    return "この端末で前に開いた金庫と鍵が違うため、開きませんでした。心当たりがなければ、パスワードを変えずにお問い合わせください。";
  }
  if (name === "ArgonParamsError") {
    return "金庫の設定がいつもと違うため、開きませんでした。心当たりがなければ、パスワードを変えずにお問い合わせください。";
  }
  return null;
}

/** How long the prompt waits for the vault record before calling it offline. */
const LOADING_GRACE_MS = 10_000;

/** Lets a "確認しています…" state paint before Argon2 blocks the main thread. */
const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** The one prompt that opens, creates or confirms the vault for a purpose. */
export function VaultDialog() {
  const request = useVaultGate((s) => s.request);
  // Keyed per request, so nothing typed for one survives into the next.
  return request ? <VaultPrompt key={request.id} request={request} /> : null;
}

/**
 * How many notes a folder lock would change, and for an unlock how many it
 * leaves locked, for the confirmation text. The same plans the lock itself
 * follows, so the numbers are what will happen.
 */
function useFolderNoteCounts(purpose: VaultPurpose): { count: number | null; keep: number } {
  const folderId =
    purpose.kind === "lockFolder" || purpose.kind === "unlockFolder" ? purpose.folderId : null;
  const locking = purpose.kind === "lockFolder";
  return (
    useLiveQuery(
      async () => {
        if (!folderId) return { count: null, keep: 0 };
        const [folders, notes] = await Promise.all([db().folders.toArray(), db().notes.toArray()]);
        // Only what the person can see: trashed notes change too, silently.
        const visible = new Set(notes.filter((n) => n.deletedAt === null).map((n) => n.noteId));
        if (locking) {
          return {
            count: planFolderLock(folderId, folders, notes).filter((id) => visible.has(id)).length,
            keep: 0,
          };
        }
        const plan = planFolderUnlock(folderId, folders, notes);
        return {
          count: plan.unlock.filter((id) => visible.has(id)).length,
          keep: plan.keep.filter((id) => visible.has(id)).length,
        };
      },
      [folderId, locking],
      { count: null, keep: 0 },
    ) ?? { count: null, keep: 0 }
  );
}

function VaultPrompt({ request }: { request: VaultRequest }) {
  const { purpose } = request;
  const finish = useVaultGate((s) => s.finish);
  const availability = useVaultRecord((s) => s.availability);
  const record = useVaultRecord((s) => s.record);
  const online = useOnline();
  const unlocked = useVaultUnlocked();
  const platform = usePlatformPasskey();
  const setup = useMutation(api.vault.setup);
  const markChecked = useMutation(api.vault.markRecoveryChecked);
  const rewrap = useMutation(api.vault.rewrap);

  const local = useLocalPasskeyIds();
  const passkeys = record?.passkeys ?? [];
  // Offered first only where it has worked before: a passkey kept on another
  // device, or in another browser, ends in the browser's own "no passkey on
  // this device" sheet.
  const passkeyReady = platform && passkeys.some((entry) => local.includes(entry.credentialId));
  // One made elsewhere may still be here (synced through iCloud Keychain, say),
  // so it can be tried, but only when asked for.
  const passkeyMaybe = platform && passkeys.length > 0 && !passkeyReady;
  const ctx: GateContext = { availability, online, unlocked, passkeyReady };
  const [method] = useState(() => unlockMethodName());
  const counts = useFolderNoteCounts(purpose);
  const copy = purposeCopy(purpose, { method, noteCount: counts.count, keepCount: counts.keep });
  const blockedOffline = needsServer(purpose) && !online;

  const [gate, dispatch] = useReducer(gateReducer, undefined, () => {
    const start = startGate(purpose, ctx);
    if ("immediate" in start) return { view: "confirm" as GateView, notice: null };
    // A sheet the tap already started belongs on the passkey screen.
    if (request.auto && start.view !== "create")
      return { view: "passkey" as GateView, notice: null };
    return { view: start.view, notice: null };
  });
  const { view, notice } = gate;

  const [error, setError] = useState<string | null>(null);
  // "passkey": a system sheet is up, which closing may cancel. "work": a key
  // is being derived or saved, which closing must not interrupt. "device":
  // the desktop app's own check is up (Touch ID, and on a Mac perhaps the
  // keychain asking for its password after an update), which may be long in
  // answering or never answer: closing is free meanwhile, and so is the
  // password. (As "work", it held the prompt shut for as long: no cancel,
  // no password, the whole app behind it.)
  const [pending, setPending] = useState<"passkey" | "work" | "device" | null>(null);
  /** The device's check under way: counted up as it is given up, so its answer, coming late, does nothing. */
  const deviceRun = useRef(0);
  useEffect(() => {
    const runs = deviceRun;
    return () => {
      runs.current += 1;
    };
  }, []);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [recoveryInput, setRecoveryInput] = useState("");
  const [retryPasskey, setRetryPasskey] = useState<string | null>(null);
  const [freshKey, setFreshKey] = useState<{ key: string; iv: ArrayBuffer } | null>(null);
  const [newPassword, setNewPassword] = useState<{ open: boolean; value: string; again: string }>({
    open: false,
    value: "",
    again: "",
  });
  const abort = useRef<AbortController | null>(null);
  // The recovery key that opened the vault, kept only while the offer to set a
  // new password is on screen.
  const recoveredKey = useRef<Uint8Array | null>(null);
  // The new vault's key, kept from creation until the offer to use Face ID /
  // Touch ID is answered, so that offer does not ask for the password again.
  const [createdRaw, setCreatedRaw] = useState<Uint8Array | null>(null);
  const createdRawRef = useRef<Uint8Array | null>(null);
  const [enrolling, setEnrolling] = useState(false);
  // The vault key, taken from the password only once the offer to add a
  // passkey here is accepted, and dropped as soon as it is answered.
  const [offerRaw, setOfferRaw] = useState<Uint8Array | null>(null);
  const offerRawRef = useRef<Uint8Array | null>(null);
  const content = useRef<HTMLDivElement>(null);
  // The desktop app's own check (Touch ID, Windows Hello), in place of a
  // passkey there (lib/vault/device-unlock.ts).
  const device = useDeviceUnlock();
  const deviceLabel = device.kind ? deviceUnlockLabel(device.kind) : null;
  const [deviceOffer, setDeviceOffer] = useState(false);
  const deviceTried = useRef(false);

  useEffect(() => {
    dispatch({ type: "context", ctx: { availability, online, unlocked, passkeyReady } });
  }, [availability, online, unlocked, passkeyReady]);

  // Opened while the vault was already open and nothing needs confirming.
  useEffect(() => {
    if ("immediate" in startGate(purpose, ctx)) finish({ ok: true });
    // Only at mount: later changes are handled by the reducer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (view !== "loading") return;
    const timer = setTimeout(() => dispatch({ type: "loadingTimedOut" }), LOADING_GRACE_MS);
    return () => clearTimeout(timer);
  }, [view]);

  // On closing for good, not on StrictMode's cleanup and set-up again at
  // mount: that would cancel the sheet the tap started, and the prompt
  // would then offer a second one.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      queueMicrotask(() => {
        if (mounted.current) return;
        abort.current?.abort();
        if (recoveredKey.current) wipe(recoveredKey.current);
        if (createdRawRef.current) wipe(createdRawRef.current);
        if (offerRawRef.current) wipe(offerRawRef.current);
      });
    };
  }, []);

  // Focus the screen's main control. A text field only with a mouse or
  // trackpad: on a phone it would raise the keyboard over the prompt.
  const fine = useMediaQuery("(pointer: fine)");
  useEffect(() => {
    const target = content.current?.querySelector<HTMLElement>("[data-autofocus]");
    if (!target) return;
    if (target instanceof HTMLInputElement && !fine) return;
    target.focus();
  }, [view, fine, newPassword.open]);

  const narrow = useMediaQuery("(max-width: 639px)");
  const keyboard = useKeyboardInset();

  const ok = () => finish({ ok: true });

  /** The vault exists and is open: carry on with whatever asked for it. */
  const finishCreation = () => {
    if (createdRawRef.current) wipe(createdRawRef.current);
    createdRawRef.current = null;
    setCreatedRaw(null);
    // Only when nothing follows; otherwise the next thing says it is done.
    if (purpose.kind === "setup") toast.success("金庫を作成しました");
    ok();
  };
  const cancel = () => {
    // The offer of the computer's check comes once the vault is open: closed
    // (Esc, ×, a click beside it), it is あとで, and what asked for the vault
    // goes on. It was called off, the vault open behind it.
    if (deviceOffer) {
      declineDeviceOffer();
      return;
    }
    abort.current?.abort();
    deviceRun.current += 1;
    finish(dismissResult(view) === "ok" ? { ok: true } : { ok: false, reason: "cancelled" });
  };

  /**
   * `guess`: no passkey is known to be this browser's own, so a sheet that
   * comes to nothing most likely means there is none here. The password
   * screen then says so, instead of offering the same sheet again.
   */
  const handleAttempt = ({ attempt, controller }: AutoPasskey, guess = false) => {
    abort.current = controller;
    setPending("passkey");
    setError(null);
    void attempt
      .then(async ({ entry, output }) => {
        const full = record?.passkeys.find((p) => p.credentialId === entry.credentialId);
        if (!full) throw new PrfUnsupportedError();
        try {
          await unlockWithPrf(full, output);
        } catch {
          // The passkey answered, but its secret no longer opens this vault.
          throw new StalePasskeyError();
        }
        void rememberLocalPasskey(entry.credentialId);
        setRetryPasskey(null);
        ok();
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        if (cause instanceof PasskeyCancelledError) {
          if (guess) dispatch({ type: "passkeyFailed", notFound: true });
          return;
        }
        if (cause instanceof PasskeyNeedsRetryError) {
          setRetryPasskey(cause.credentialId);
          setError(`もう一度 ${method} で確認してください。`);
          return;
        }
        setError(
          cause instanceof StalePasskeyError
            ? withMethod(
                method,
                "の登録が古くなっています。パスワードで開いたあと、設定で登録し直してください。",
              )
            : cause instanceof PrfUnsupportedError
              ? cause.message
              : withMethod(method, "で開けませんでした。パスワードを使ってください。"),
        );
        dispatch({ type: "passkeyFailed" });
      })
      .finally(() => {
        if (abort.current === controller) abort.current = null;
        setPending(null);
      });
  };

  // Started from the tap that asked, before the prompt was even drawn.
  const autoHandled = useRef(false);
  useEffect(() => {
    if (autoHandled.current || !request.auto) return;
    autoHandled.current = true;
    handleAttempt(request.auto);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** One tap, one system sheet: nothing is awaited before it starts. */
  const runPasskey = () => {
    if (!record || pending) return;
    const controller = new AbortController();
    const attempt = startPasskey(record.passkeys, localPasskeyIds(), {
      signal: controller.signal,
      only: retryPasskey ?? undefined,
    });
    handleAttempt({ attempt, controller }, !passkeyReady);
  };

  /** Whether to ask, after the password, to add a passkey in this browser. */
  const offerDue = async () => {
    // The desktop app offers its own check instead (deviceOfferDue).
    if (device.kind) return false;
    if (!platform || !online || passkeyReady || passkeys.length >= MAX_PASSKEYS) return false;
    const declinedAt = await getMeta<number>(META.passkeyOfferAt, 0);
    return Date.now() - declinedAt > OFFER_AGAIN_MS;
  };

  const acceptOffer = () =>
    work(async () => {
      if (!record) return;
      try {
        const raw = await openVaultRaw(record, { password });
        offerRawRef.current = raw;
        setOfferRaw(raw);
      } catch {
        setError(
          withMethod(method, "の登録を始められませんでした。あとで設定から登録してください。"),
        );
      }
    });

  const endOffer = () => {
    if (offerRawRef.current) wipe(offerRawRef.current);
    offerRawRef.current = null;
    setOfferRaw(null);
    ok();
  };

  const declineOffer = () => {
    void setMeta(META.passkeyOfferAt, Date.now());
    endOffer();
  };

  const work = async (run: () => Promise<void>) => {
    if (pending === "work" || pending === "passkey") return;
    // The device's check still unanswered: given up for this (the password, say).
    if (pending === "device") deviceRun.current += 1;
    setPending("work");
    setError(null);
    await nextFrame();
    try {
      await run();
    } finally {
      setPending(null);
    }
  };

  /** Whether to ask, after the password, to open with the computer's check from now on. */
  const deviceOfferDue = async () => {
    if (!device.kind || device.enrolled) return false;
    const declinedAt = await getMeta<number>(META.deviceUnlockOfferAt, 0);
    return Date.now() - declinedAt > OFFER_AGAIN_MS;
  };

  /**
   * Opens the vault with the computer's check; the password stays there if
   * it does not, and while it is waited for.
   */
  const runDevice = async () => {
    if (pending) return;
    const run = (deviceRun.current += 1);
    const mine = () => deviceRun.current === run;
    setPending("device");
    setError(null);
    try {
      await unlockWithDeviceCheck(mine);
    } catch (cause) {
      if (mine() && !(cause instanceof DeviceUnlockCancelled)) {
        setError(`${deviceLabel ?? "この端末の認証"}で開けませんでした。パスワードで開いてください。`);
      }
      return;
    } finally {
      if (mine()) setPending(null);
    }
    if (mine()) ok();
  };

  // Asked for at once where this device opens with it, as a passkey here is.
  useEffect(() => {
    if (deviceTried.current || !device.enrolled || view !== "password" || unlocked) return;
    deviceTried.current = true;
    void runDevice();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device.enrolled, view, unlocked]);

  const acceptDeviceOffer = async () => {
    if (!record || pending) return;
    const run = (deviceRun.current += 1);
    const mine = () => deviceRun.current === run;
    setPending("work");
    setError(null);
    await nextFrame();
    let raw: Uint8Array | null = null;
    try {
      raw = await openVaultRaw(record, { password });
      // The computer's check from here: あとで is free while it is waited for.
      if (mine()) setPending("device");
      await enrollDeviceUnlock(raw);
    } catch (cause) {
      if (mine() && !(cause instanceof DeviceUnlockCancelled)) {
        setError(`${deviceLabel}を使えるようにできませんでした。あとで設定から設定してください。`);
      }
      return;
    } finally {
      if (raw) wipe(raw);
      if (mine()) setPending(null);
    }
    if (!mine()) return;
    toast.success(`次からは ${deviceLabel} で金庫を開けます`);
    ok();
  };

  const declineDeviceOffer = () => {
    deviceRun.current += 1;
    void setMeta(META.deviceUnlockOfferAt, Date.now());
    ok();
  };

  const submitPassword = () =>
    work(async () => {
      if (!record) return;
      if (password.length === 0) {
        setError("金庫のパスワードを入力してください。");
        return;
      }
      try {
        await unlockWithPassword(record, password);
      } catch (cause) {
        setError(refusedRecord(cause) ?? t.vault.wrongPassword);
        return;
      }
      if (await deviceOfferDue()) {
        setDeviceOffer(true);
        return;
      }
      if (await offerDue()) {
        dispatch({ type: "openedWithPassword", offer: true });
        return;
      }
      ok();
    });

  const submitRecovery = () =>
    work(async () => {
      if (!record) return;
      const parsed = parseRecoveryKey(recoveryInput);
      if (!parsed.ok) {
        setError(
          parsed.reason === "legacy"
            ? "このリカバリーキーは、以前の不具合で一部しか表示されていなかったため使えません。金庫のパスワードで開いたあと、設定でリカバリーキーを作り直してください。"
            : `リカバリーキーは ${RECOVERY_KEY_LENGTH} 文字です（いま ${parsed.length} 文字）。`,
        );
        return;
      }
      try {
        await unlockWithRecoveryKey(record, parsed.key);
      } catch (cause) {
        setError(refusedRecord(cause) ?? "このリカバリーキーでは開けません。");
        return;
      }
      recoveredKey.current = parsed.key;
      dispatch({ type: "openedWithRecovery" });
    });

  const saveNewPassword = () =>
    work(async () => {
      if (!record || !recoveredKey.current) return;
      if (newPassword.value.length < MIN_PASSWORD) {
        setError(`新しいパスワードは ${MIN_PASSWORD} 文字以上にしてください。`);
        return;
      }
      if (newPassword.value !== newPassword.again) {
        setError("2 つの新しいパスワードが一致しません。");
        return;
      }
      const raw = await openVaultRaw(record, { recoveryKey: recoveredKey.current });
      try {
        const next = await rewrapPasswordFromRaw(raw, newPassword.value);
        const result = await rewrap({ ...next, expectedVersion: record.version });
        if (result.status === "stale") {
          setError("ほかの端末で金庫の設定が変わりました。あとで設定からもう一度お試しください。");
          return;
        }
        if (result.status !== "ok") throw new Error(result.status);
      } catch {
        setError("変更できませんでした。インターネット接続を確認して、もう一度お試しください。");
        return;
      } finally {
        wipe(raw);
      }
      toast.success("金庫のパスワードを再設定しました");
      ok();
    });

  const submitCreate = () => {
    if (password.length < MIN_PASSWORD) {
      setError(`パスワードは ${MIN_PASSWORD} 文字以上にしてください。`);
      return;
    }
    if (password !== confirm) {
      setError("2 つのパスワードが一致しません。");
      return;
    }
    dispatch({ type: "setupStarted" });
    void work(async () => {
      try {
        const result = await setUpVault(
          password,
          (prepared) => setup({ ...prepared, recoveryFormat: RECOVERY_FORMAT }),
          DEFAULT_ARGON,
          // Kept only if Face ID / Touch ID can be offered right after.
          { keepRaw: platform },
        );
        if (result.status !== "ok") {
          // A vault already exists, made on another device or a moment ago in
          // another tab. Its key is the one every locked note uses.
          setPassword("");
          setConfirm("");
          dispatch({ type: "setupAlready" });
          return;
        }
        setFreshKey({ key: formatRecoveryKey(result.recoveryKey), iv: result.recWrapIv });
        wipe(result.recoveryKey);
        createdRawRef.current = result.raw;
        setCreatedRaw(result.raw);
        dispatch({ type: "setupSucceeded" });
      } catch {
        setError(
          "金庫を作成できませんでした。インターネット接続を確認して、もう一度お試しください。",
        );
        dispatch({ type: "setupFailed" });
      }
    });
  };

  const locked = pending === "work" || holdsOpen(view);

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !locked) cancel();
      }}
    >
      <DialogContent
        ref={content}
        className={cn(
          "sm:max-w-md",
          // On a phone, a sheet from the bottom, lifted above the keyboard.
          "max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:max-h-[85dvh] max-sm:max-w-full max-sm:translate-x-0 max-sm:translate-y-0 max-sm:overflow-y-auto max-sm:rounded-t-2xl max-sm:rounded-b-none max-sm:pb-[max(1rem,env(safe-area-inset-bottom))]",
        )}
        style={narrow ? { bottom: keyboard } : undefined}
        showCloseButton={!locked}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (request.returnFocus?.isConnected) request.returnFocus.focus();
        }}
        onEscapeKeyDown={(event) => locked && event.preventDefault()}
        onInteractOutside={(event) => locked && event.preventDefault()}
      >
        {deviceOffer && deviceLabel ? (
          <>
            <DialogHeader>
              <DialogTitle>{`このアプリでも ${deviceLabel} で開けるようにしますか？`}</DialogTitle>
              <DialogDescription>
                {`次からはパスワードを入力せずに、${deviceLabel} だけで金庫を開けます。開くための鍵は、このパソコンだけに保存されます。`}
              </DialogDescription>
            </DialogHeader>
            <ErrorLine error={error} />
            <DialogFooter>
              <Button variant="ghost" onClick={declineDeviceOffer} disabled={pending === "work"}>
                あとで
              </Button>
              <Button
                onClick={() => void acceptDeviceOffer()}
                disabled={pending !== null}
                className="gap-2"
                data-autofocus
              >
                {pending !== null ? (
                  <Loader2 className="size-4 animate-spin" aria-hidden />
                ) : (
                  <Fingerprint className="size-4" aria-hidden />
                )}
                {`${deviceLabel} を使う`}
              </Button>
            </DialogFooter>
          </>
        ) : view === "createKey" && freshKey ? (
          <RecoveryKeyView
            recoveryKey={freshKey.key}
            onConfirmed={async () => {
              const outcome = await recordKeptKey(() => markChecked({ recWrapIv: freshKey.iv }));
              if (outcome === "stale") {
                toast.error(
                  "ほかの端末でリカバリーキーが作り直されました。このキーは使えません。設定で作り直してください。",
                );
              }
              const offer = platform && online && createdRawRef.current !== null;
              dispatch({ type: "keyConfirmed", passkeyOffer: offer });
              if (!offer) finishCreation();
            }}
          />
        ) : view === "createPasskey" && record && createdRaw ? (
          enrolling ? (
            <PasskeyEnrollSteps
              record={record}
              raw={createdRaw}
              cancelLabel="あとで"
              onCancel={finishCreation}
              onDone={(result) => {
                toast.success(
                  result === "added"
                    ? withMethod(`この端末で ${method}`, "を使えるようにしました")
                    : "この端末のパスキーを使えるようにしました",
                );
                finishCreation();
              }}
            />
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>{withMethod(method, "でも開けるようにしますか？")}</DialogTitle>
                <DialogDescription>
                  {withMethod(
                    `次からはパスワードを入力せずに、${method}`,
                    "だけで金庫を開けます。",
                  )}
                  この端末にパスキーが保存されます。
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="ghost" onClick={finishCreation}>
                  あとで
                </Button>
                <Button onClick={() => setEnrolling(true)} className="gap-2" data-autofocus>
                  <Fingerprint className="size-4" aria-hidden />
                  {withMethod(method, "を使う")}
                </Button>
              </DialogFooter>
            </>
          )
        ) : view === "offerPasskey" && record ? (
          offerRaw ? (
            <PasskeyEnrollSteps
              record={record}
              raw={offerRaw}
              cancelLabel="あとで"
              onCancel={declineOffer}
              onDone={(result) => {
                toast.success(
                  result === "added"
                    ? withMethod(`この端末で ${method}`, "を使えるようにしました")
                    : "この端末のパスキーを使えるようにしました",
                );
                endOffer();
              }}
            />
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>
                  {withMethod(`この端末でも ${method}`, "で開けるようにしますか？")}
                </DialogTitle>
                <DialogDescription>
                  {withMethod(
                    `次からはパスワードを入力せずに、${method}`,
                    "だけで金庫を開けます。",
                  )}
                  パスキーはこの端末（いま使っているブラウザ）に保存されます。
                </DialogDescription>
              </DialogHeader>
              <ErrorLine error={error} />
              <DialogFooter>
                <Button variant="ghost" onClick={declineOffer} disabled={pending !== null}>
                  あとで
                </Button>
                <Button
                  onClick={() => void acceptOffer()}
                  disabled={pending !== null}
                  className="gap-2"
                  data-autofocus
                >
                  {pending === "work" ? (
                    <Loader2 className="size-4 animate-spin" aria-hidden />
                  ) : (
                    <Fingerprint className="size-4" aria-hidden />
                  )}
                  {withMethod(method, "を使う")}
                </Button>
              </DialogFooter>
            </>
          )
        ) : view === "offline" ? (
          <>
            <DialogHeader>
              <DialogTitle>金庫を開けません</DialogTitle>
              <DialogDescription>
                この端末にはまだ金庫の情報がありません。インターネットに接続してから、もう一度お試しください。
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="ghost" onClick={cancel} data-autofocus>
                {t.action.close}
              </Button>
            </DialogFooter>
          </>
        ) : view === "loading" ? (
          <>
            <Header title={copy.title} body={copy.body} />
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" aria-hidden />
              金庫の情報を読み込んでいます…
            </p>
            <DialogFooter>
              <Button variant="ghost" onClick={cancel}>
                {t.action.cancel}
              </Button>
            </DialogFooter>
          </>
        ) : view === "confirm" ? (
          <>
            <Header title={copy.title} body={copy.body} />
            {blockedOffline ? <OfflineNote text={copy.offline} /> : null}
            <DialogFooter>
              <Button variant="ghost" onClick={cancel}>
                {t.action.cancel}
              </Button>
              <Button
                onClick={ok}
                disabled={blockedOffline}
                variant={purpose.kind.startsWith("unlock") ? "destructive" : "default"}
                data-autofocus
              >
                {copy.verb}
              </Button>
            </DialogFooter>
          </>
        ) : view === "recovered" ? (
          <>
            <DialogHeader>
              <DialogTitle>新しいパスワードを設定しますか？</DialogTitle>
              <DialogDescription>
                リカバリーキーで開きました。新しいパスワードを決めておくと、次からはパスワードで開けます。
              </DialogDescription>
            </DialogHeader>
            {newPassword.open ? (
              <form
                className="space-y-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void saveNewPassword();
                }}
              >
                <Field id="recovered-password" label="新しいパスワード">
                  <PasswordInput
                    id="recovered-password"
                    value={newPassword.value}
                    autoComplete="new-password"
                    enterKeyHint="next"
                    onChange={(event) =>
                      setNewPassword((s) => ({ ...s, value: event.target.value }))
                    }
                    data-autofocus
                  />
                </Field>
                <Field id="recovered-again" label="新しいパスワード（確認）">
                  <PasswordInput
                    id="recovered-again"
                    value={newPassword.again}
                    autoComplete="new-password"
                    enterKeyHint="go"
                    onChange={(event) =>
                      setNewPassword((s) => ({ ...s, again: event.target.value }))
                    }
                  />
                </Field>
                <ErrorLine error={error} />
                <DialogFooter>
                  <Button type="button" variant="ghost" onClick={ok} disabled={pending !== null}>
                    あとで
                  </Button>
                  <Button type="submit" disabled={pending !== null || !online}>
                    <Spinner on={pending === "work"} />
                    設定する
                  </Button>
                </DialogFooter>
              </form>
            ) : (
              <DialogFooter>
                <Button variant="ghost" onClick={ok}>
                  あとで
                </Button>
                <Button
                  onClick={() => setNewPassword((s) => ({ ...s, open: true }))}
                  data-autofocus
                >
                  新しいパスワードを設定
                </Button>
              </DialogFooter>
            )}
          </>
        ) : view === "create" || view === "creating" ? (
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              submitCreate();
            }}
          >
            <Header
              title="金庫を作成"
              body={`${creationLead(purpose) ?? ""}${purposeCopy({ kind: "setup" }).body}`}
            />
            <div className="space-y-3">
              <Field id="vault-password" label="金庫のパスワード">
                <PasswordInput
                  id="vault-password"
                  value={password}
                  autoComplete="new-password"
                  enterKeyHint="next"
                  onChange={(event) => setPassword(event.target.value)}
                  aria-invalid={error ? true : undefined}
                  aria-describedby="vault-password-hint"
                  data-autofocus
                />
                <p id="vault-password-hint" className="text-xs text-muted-foreground">
                  8 文字以上。Memoca へのログインとは別の、金庫専用のパスワードです。
                </p>
              </Field>
              <Field id="vault-confirm" label={t.vault.passwordAgain}>
                <PasswordInput
                  id="vault-confirm"
                  value={confirm}
                  autoComplete="new-password"
                  enterKeyHint="go"
                  onChange={(event) => setConfirm(event.target.value)}
                  aria-invalid={error ? true : undefined}
                />
              </Field>
              <p className="text-xs text-muted-foreground">
                このパスワードを忘れても、次に表示するリカバリーキーがあれば開けます。両方なくすと、誰にも開けません。
              </p>
              <ErrorLine error={error} />
              {!online ? <OfflineNote text="金庫の作成にはインターネット接続が必要です。" /> : null}
            </div>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={cancel} disabled={locked}>
                {t.action.cancel}
              </Button>
              <Button type="submit" disabled={locked || !online}>
                <Spinner on={view === "creating"} />
                {view === "creating" ? "金庫を作成しています…" : "作成する"}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          // passkey, password or recovery: opening the vault, for the purpose.
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (view === "password") void submitPassword();
              else if (view === "recovery") void submitRecovery();
              else runPasskey();
            }}
          >
            <Header
              title={copy.title}
              body={view === "recovery" ? "保管したリカバリーキーを入力してください。" : copy.body}
            />
            {notice ? (
              <p role="status" className="rounded-md border px-3 py-2 text-sm">
                {notice === "createdElsewhere"
                  ? "ほかの端末で金庫が作成されました。その金庫のパスワードで開いてください。"
                  : notice === "passkeyNotFound"
                    ? withMethod(
                        method,
                        "で開けませんでした。この端末（いま使っているブラウザ）にはパスキーが登録されていない可能性があります。パスワードで開くと、この端末でも使えるように登録できます。",
                      )
                    : "このアカウントにはすでに金庫があります。金庫のパスワードで開いてください。"}
              </p>
            ) : null}

            {view === "passkey" ? (
              <Button
                type="button"
                className="w-full gap-2"
                onClick={runPasskey}
                disabled={pending !== null || blockedOffline}
                data-autofocus
              >
                {pending === "passkey" ? (
                  <Loader2 className="size-4 animate-spin" aria-hidden />
                ) : (
                  <Fingerprint className="size-4" aria-hidden />
                )}
                {pending === "passkey"
                  ? withMethod(method, "で確認しています…")
                  : retryPasskey
                    ? withMethod(`もう一度 ${method}`, "で続ける")
                    : passkeyAction(purpose, method)}
              </Button>
            ) : view === "password" ? (
              <>
                {device.enrolled && deviceLabel ? (
                  <Button
                    type="button"
                    className="w-full gap-2"
                    onClick={() => void runDevice()}
                    disabled={pending !== null}
                  >
                    {pending === "device" ? (
                      <Loader2 className="size-4 animate-spin" aria-hidden />
                    ) : (
                      <Fingerprint className="size-4" aria-hidden />
                    )}
                    {pending === "device" ? `${deviceLabel} の確認を待っています…` : `${deviceLabel} で開く`}
                  </Button>
                ) : null}
                {pending === "device" && deviceLabel ? (
                  <p role="status" className="text-muted-foreground text-xs leading-relaxed">
                    {device.kind === "touchId"
                      ? "「Memoca がキーチェーンに含まれるキーへアクセスしようとしています」と出たときは、Mac のログインパスワードを入力して「常に許可」を押してください（アプリを更新したあとに 1 回出ます。ほかの窓の後ろに隠れていることがあります）。下の金庫のパスワードでも開けます。"
                      : `${deviceLabel} の画面で確認してください。下の金庫のパスワードでも開けます。`}
                  </p>
                ) : null}
                <Field id="vault-unlock-password" label="金庫のパスワード">
                  <PasswordInput
                    id="vault-unlock-password"
                    value={password}
                    autoComplete="current-password"
                    enterKeyHint="go"
                    onChange={(event) => setPassword(event.target.value)}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? "vault-error" : undefined}
                    data-autofocus
                  />
                </Field>
              </>
            ) : (
              <Field id="vault-recovery" label={t.vault.recoveryKey}>
                <Input
                  id="vault-recovery"
                  value={recoveryInput}
                  onChange={(event) => setRecoveryInput(event.target.value)}
                  placeholder={`XXXX-XXXX-XXXX-…（${RECOVERY_KEY_LENGTH} 文字）`}
                  aria-describedby="vault-recovery-hint"
                  aria-invalid={error ? true : undefined}
                  autoCapitalize="characters"
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  enterKeyHint="go"
                  className="font-mono"
                  data-autofocus
                />
                <p id="vault-recovery-hint" className="text-xs text-muted-foreground">
                  大文字・小文字、ハイフンや空白はどちらでもかまいません。（
                  {recoveryKeyCharacters(recoveryInput)} / {RECOVERY_KEY_LENGTH} 文字）
                </p>
              </Field>
            )}

            <ErrorLine error={error} />
            {blockedOffline ? <OfflineNote text={copy.offline} /> : null}

            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {view !== "password" ? (
                <LinkButton onClick={() => dispatch({ type: "usePassword" })}>
                  パスワードを使う
                </LinkButton>
              ) : passkeyReady ? (
                <LinkButton onClick={() => dispatch({ type: "usePasskey" })}>
                  {withMethod(method, "を使う")}
                </LinkButton>
              ) : passkeyMaybe && notice !== "passkeyNotFound" && !blockedOffline ? (
                // A try, started inside this tap, for a passkey that may be
                // synced here from another device.
                <LinkButton
                  onClick={() => {
                    dispatch({ type: "usePasskey" });
                    runPasskey();
                  }}
                >
                  <Fingerprint className="size-3.5" aria-hidden />
                  {withMethod(method, "を試す")}
                </LinkButton>
              ) : null}
              {view !== "recovery" && record?.recWrap ? (
                <LinkButton
                  onClick={() => {
                    setError(null);
                    dispatch({ type: "useRecovery" });
                  }}
                >
                  <KeyRound className="size-3.5" aria-hidden />
                  パスワードを忘れた場合
                </LinkButton>
              ) : null}
            </div>

            <DialogFooter>
              <Button type="button" variant="ghost" onClick={cancel} disabled={pending === "work"}>
                {t.action.cancel}
              </Button>
              {view !== "passkey" ? (
                <Button type="submit" disabled={pending === "work" || pending === "passkey" || blockedOffline}>
                  <Spinner on={pending === "work"} />
                  {pending === "work" ? "確認しています…" : copy.verb}
                </Button>
              ) : null}
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

class StalePasskeyError extends Error {}

/** The server accepts this many passkeys per vault (convex/lib/constants.ts). */
const MAX_PASSKEYS = 10;
/** A declined offer to add a passkey here is not repeated for this long. */
const OFFER_AGAIN_MS = 30 * 24 * 60 * 60 * 1000;

function Header({ title, body }: { title: string; body: string | string[] }) {
  return (
    <DialogHeader>
      <DialogTitle>{title}</DialogTitle>
      {typeof body === "string" ? (
        <DialogDescription>{body}</DialogDescription>
      ) : (
        <DialogDescription asChild>
          <ul className="list-disc space-y-1 pl-5">
            {body.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </DialogDescription>
      )}
    </DialogHeader>
  );
}

function Field({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}

function ErrorLine({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <p id="vault-error" role="alert" className="text-sm text-destructive">
      {error}
    </p>
  );
}

function OfflineNote({ text }: { text: string | null }) {
  if (!text) return null;
  return <p className="text-sm text-muted-foreground">{text}</p>;
}

function LinkButton({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      className="inline-flex items-center gap-1.5 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function Spinner({ on }: { on: boolean }) {
  return on ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null;
}
