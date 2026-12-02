"use client";

import { useActionState, useEffect, useState } from "react";
import Image from "next/image";
import QRCode from "qrcode";
import { mintShareAction, type ShareActionState } from "@/app/actions";

const INITIAL: ShareActionState = {};

export function ShareForm({ slug, itemId }: { slug: string; itemId: string }) {
  const [state, formAction, pending] = useActionState(mintShareAction, INITIAL);
  const [copied, setCopied] = useState(false);
  const [qr, setQr] = useState<string | null>(null);

  useEffect(() => {
    if (!state.url) return;
    let active = true;
    QRCode.toDataURL(state.url, {
      errorCorrectionLevel: "M",
      margin: 1,
      width: 220,
    })
      .then((value) => {
        if (active) setQr(value);
      })
      .catch(() => {
        if (active) setQr(null);
      });
    return () => {
      active = false;
    };
  }, [state.url]);

  async function copy() {
    if (!state.url) return;
    try {
      await navigator.clipboard.writeText(state.url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="share-form">
      <form action={formAction} className="share-form__form">
        <input type="hidden" name="slug" value={slug} />
        <input type="hidden" name="itemId" value={itemId} />
        <div className="field">
          <label className="label" htmlFor="share-days">
            Expires
          </label>
          <select className="input" id="share-days" name="days" defaultValue="14">
            <option value="1">1 day</option>
            <option value="7">7 days</option>
            <option value="14">14 days</option>
            <option value="90">90 days</option>
          </select>
        </div>
        <label className="check">
          <input type="checkbox" name="singleUse" />
          <span>Single use</span>
        </label>
        <button className="btn btn--primary" type="submit" disabled={pending}>
          {pending ? "Minting…" : "Mint share link"}
        </button>
      </form>
      {state.error ? (
        <p className="inline-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.url ? (
        <div className="share-form__result" aria-live="polite">
          <label className="label" htmlFor="share-url">
            Share link — shown once
          </label>
          <div className="share-form__row">
            <input id="share-url" className="input" readOnly value={state.url} />
            <button className="btn btn--ghost" type="button" onClick={copy}>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          {qr ? (
            <Image
              className="share-form__qr"
              src={qr}
              alt="QR code for this share link"
              width={180}
              height={180}
              unoptimized
            />
          ) : null}
          <p className="meta">
            Anyone with this link can read this one item until it expires. Revoke it from the share
            list on this page at any time.
          </p>
        </div>
      ) : null}
    </div>
  );
}
