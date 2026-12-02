"use client";

import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { SegmentedControl } from "@brief-portal/ui";
import styles from "./workbench.module.css";

export type WorkbenchTab = "inbox" | "studio";

export function WorkbenchTabs({ active }: { active: WorkbenchTab }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  function select(value: string) {
    if (value !== "inbox" && value !== "studio") return;
    startTransition(() => {
      router.push(`/workbench?tab=${value}`, { scroll: false });
    });
  }

  return (
    <div className={styles.tabs} data-pending={pending || undefined}>
      <SegmentedControl
        label="Workbench section"
        value={active}
        onChange={select}
        items={[
          { id: "inbox", label: "Inbox" },
          { id: "studio", label: "Studio" },
        ]}
      />
    </div>
  );
}
