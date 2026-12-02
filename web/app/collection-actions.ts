"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  addCollectionItem,
  createCollection,
  deleteCollection,
  getCollection,
  removeCollectionItem,
  reorderCollectionItems,
  setCollectionItemPinned,
  updateCollection,
  type Collection,
  type CollectionQuery,
  type CollectionSort,
  type CollectionVisibility,
} from "@/lib/collections";
import { ApiError } from "@/lib/http";
import { getSessionUser } from "@/lib/session";
import type { ItemStatus, ItemType } from "@/lib/types";

export type CollectionActionState = {
  error?: string;
  ok?: string;
};

export type CollectionItemActionState = CollectionActionState;

const ITEM_TYPES: readonly ItemType[] = [
  "report",
  "deck",
  "diagram",
  "tool",
  "code-review",
  "design-system",
  "explainer",
  "data",
  "letter",
  "answer",
  "other",
];

const ITEM_STATUSES: readonly ItemStatus[] = ["draft", "published", "archived"];
const COLLECTION_SORT_VALUES: readonly CollectionSort[] = [
  "newest",
  "oldest",
  "title",
  "recently-read",
];

function readField(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function actionError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  console.error("collection action failed", error);
  return "The collection could not be saved. Try again.";
}

function readVisibility(formData: FormData): CollectionVisibility {
  return readField(formData, "visibility") === "members" ? "members" : "private";
}

function readQuery(formData: FormData): CollectionQuery {
  const query: CollectionQuery = {};
  const text = readField(formData, "q");
  if (text) query.q = text.slice(0, 120);
  const category = readField(formData, "category");
  if (category) query.category = category.slice(0, 80);
  const type = readField(formData, "type");
  if (type && (ITEM_TYPES as readonly string[]).includes(type)) query.type = type as ItemType;
  const status = readField(formData, "status");
  if (status && (ITEM_STATUSES as readonly string[]).includes(status)) {
    query.status = status as ItemStatus;
  }
  const tags = readField(formData, "tags")
    .split(",")
    .map((tag) => tag.trim().slice(0, 40))
    .filter((tag, index, all) => tag.length > 0 && all.indexOf(tag) === index)
    .slice(0, 10);
  if (tags.length) query.tags = tags;
  const sort = readField(formData, "collectionSort");
  if (sort && (COLLECTION_SORT_VALUES as readonly string[]).includes(sort)) {
    query.sort = sort as CollectionSort;
  }
  return query;
}

function readCollectionId(formData: FormData): string {
  return readField(formData, "collectionId") || readField(formData, "id");
}

function revalidateCollection(collectionId?: string): void {
  revalidatePath("/collections");
  revalidatePath("/you");
  if (collectionId) revalidatePath(`/collections/${collectionId}`);
}

export async function createCollectionAction(
  _previous: CollectionActionState,
  formData: FormData,
): Promise<CollectionActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };

  let created: Collection | null = null;
  try {
    created = await createCollection(user.id, {
      name: readField(formData, "name"),
      description: readField(formData, "description"),
      visibility: readVisibility(formData),
      query: readQuery(formData),
    });
  } catch (error) {
    return { error: actionError(error) };
  }
  if (!created) return { error: "The collection could not be created." };

  revalidateCollection(created.id);
  redirect(`/collections/${created.id}`);
}

export async function updateCollectionAction(
  _previous: CollectionActionState,
  formData: FormData,
): Promise<CollectionActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };
  const collectionId = readCollectionId(formData);
  if (!collectionId) return { error: "Missing collection." };

  try {
    await updateCollection(user.id, collectionId, {
      name: readField(formData, "name"),
      description: readField(formData, "description"),
      visibility: readVisibility(formData),
      query: readQuery(formData),
    });
  } catch (error) {
    return { error: actionError(error) };
  }

  revalidateCollection(collectionId);
  return { ok: "Collection saved." };
}

export async function deleteCollectionAction(formData: FormData): Promise<void> {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  const collectionId = readCollectionId(formData);
  if (!collectionId) return;

  await deleteCollection(user.id, collectionId);
  revalidateCollection(collectionId);
  redirect("/collections");
}

export async function addCollectionItemAction(
  _previous: CollectionItemActionState,
  formData: FormData,
): Promise<CollectionItemActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };
  const collectionId = readCollectionId(formData);
  const itemId = readField(formData, "itemId");
  if (!collectionId || !itemId) return { error: "Choose an item to add." };

  try {
    await addCollectionItem(user.id, collectionId, itemId);
  } catch (error) {
    return { error: actionError(error) };
  }

  revalidateCollection(collectionId);
  return { ok: "Item added." };
}

export async function collectionItemAction(
  _previous: CollectionItemActionState,
  formData: FormData,
): Promise<CollectionItemActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };
  const collectionId = readCollectionId(formData);
  const itemId = readField(formData, "itemId");
  const operation = readField(formData, "op");
  if (!collectionId || !itemId) return { error: "Missing collection item." };

  try {
    if (operation === "remove") {
      await removeCollectionItem(user.id, collectionId, itemId);
    } else if (operation === "pin" || operation === "unpin") {
      await setCollectionItemPinned(user.id, collectionId, itemId, operation === "pin");
    } else if (operation === "move-up" || operation === "move-down") {
      const detail = await getCollection(user.id, collectionId);
      if (!detail) return { error: "Collection not found." };
      const manual = detail.entries;
      const index = manual.findIndex((entry) => entry.itemId === itemId);
      const target = operation === "move-up" ? index - 1 : index + 1;
      if (index < 0 || target < 0 || target >= manual.length) {
        return { ok: "Order unchanged." };
      }
      const order = manual.map((entry) => entry.itemId);
      [order[index], order[target]] = [order[target], order[index]];
      await reorderCollectionItems(user.id, collectionId, order);
    } else {
      return { error: "Unknown collection action." };
    }
  } catch (error) {
    return { error: actionError(error) };
  }

  revalidateCollection(collectionId);
  return {
    ok:
      operation === "remove"
        ? "Item removed."
        : operation === "pin"
          ? "Item pinned."
          : operation === "unpin"
            ? "Item unpinned."
            : "Order saved.",
  };
}
