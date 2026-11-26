/** IPC surface needed by the session log dialog. */

import { api, type AppApi } from "../ipc/commands";

export type SessionLogApi = Pick<
  AppApi,
  | "listSessionLogs"
  | "readSessionLog"
  | "exportSessionLog"
  | "deleteSessionLog"
  | "startSessionLog"
  | "pauseSessionLog"
  | "sessionLogStatus"
  | "openSessionLogsFolder"
>;

export const sessionLogApi: SessionLogApi = api;
