export type SetupCheck = {
  key: "database" | "storage" | "email";
  label: string;
  ok: boolean;
  detail: string;
};

export type SetupState = {
  error: string | null;
};

export const INITIAL_SETUP_STATE: SetupState = { error: null };
