"use client";

import { useState } from "react";
import { Button } from "@brief-portal/ui";
import styles from "./workbench.module.css";

export function AgentContract({ contract }: { contract: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(contract);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className={styles.stack}>
      <textarea
        className={`${styles.textarea} ${styles.contract}`}
        aria-label="Copy for agent"
        readOnly
        rows={18}
        spellCheck={false}
        value={contract}
        onFocus={(event) => event.currentTarget.select()}
      />
      <div className={styles.buttonRow}>
        <Button type="button" variant="secondary" onClick={copy}>
          {copied ? "Copied" : "Copy contract"}
        </Button>
        <span className={styles.muted} role="status">
          {copied ? "Agent contract copied to the clipboard." : "Select all and copy if the clipboard is blocked."}
        </span>
      </div>
    </div>
  );
}
