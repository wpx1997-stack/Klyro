import { describe, expect, it } from "vitest";
import type { ForwardForm, Session } from "../ipc/types";
import {
  createFormDefaults,
  formStateFromSession,
  toSessionFormDto,
  validateSessionForm,
  type SessionFormState,
} from "./session-form";

function emptyForm(): SessionFormState {
  return createFormDefaults({ port: "" });
}

function validForm(): SessionFormState {
  return createFormDefaults({
    name: "prod-web-01",
    host: "10.0.0.5",
    user: "deploy",
    port: "22",
    password: "qs-test-password",
    credentialState: "present",
  });
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "s-1",
    name: "prod-web-01",
    folderId: null,
    host: "10.0.0.5",
    port: 22,
    user: "deploy",
    authType: "password",
    keyPath: null,
    proxyType: "none",
    proxyHost: null,
    proxyPort: null,
    jumpHost: null,
    keepalive: 30,
    timeout: 10,
    autoReconnect: true,
    defaultPath: null,
    startCommand: null,
    logEnabled: true,
    tags: [],
    note: null,
    color: "blue",
    favorite: false,
    lastConnectedAt: null,
    createdAt: "2026-11-24T00:00:00Z",
    updatedAt: "2026-11-24T00:00:00Z",
    forwards: [],
    credentialState: "present",
    ...overrides,
  };
}

describe("validateSessionForm", () => {
  it("requires name, host, user, and valid port", () => {
    const errors = validateSessionForm(emptyForm(), "create");
    expect(errors.name).toBe("请输入会话名称");
    expect(errors.host).toBe("请输入主机地址");
    expect(errors.user).toBe("请输入用户名");
    expect(errors.port).toBe("端口必须在 1–65535 之间");
  });

  it("requires password on password create", () => {
    const form: SessionFormState = { ...validForm(), authType: "password", password: "" };
    expect(validateSessionForm(form, "create").password).toBe("请输入密码");
  });

  it("does not require password on update when one is saved", () => {
    const form: SessionFormState = { ...validForm(), authType: "password", password: "" };
    expect(validateSessionForm(form, "update").password).toBeUndefined();
  });

  it("requires key path on key auth", () => {
    const form: SessionFormState = { ...validForm(), authType: "key", keyPath: "" };
    expect(validateSessionForm(form, "create").keyPath).toBe("请选择或输入私钥路径");
  });

  it("requires a new password on update when the credential is missing", () => {
    const form: SessionFormState = { ...validForm(), credentialState: "missing", password: "" };
    expect(validateSessionForm(form, "update").password).toBe("请输入密码");
  });

  it("requires a new password when clearing while staying password auth", () => {
    const form = { ...validForm(), password: "", clearPassword: true };
    expect(validateSessionForm(form, "update").password).toBe("请输入密码");
  });

  it("does not require password when switching to key auth", () => {
    const form: SessionFormState = {
      ...validForm(),
      authType: "key",
      keyPath: "C:/keys/id_ed25519",
      password: "",
    };
    expect(validateSessionForm(form, "update").password).toBeUndefined();
  });

  it("requires a new password when switching from key auth", () => {
    const form: SessionFormState = {
      ...validForm(),
      authType: "password",
      savedAuthType: "key",
      password: "",
    };
    expect(validateSessionForm(form, "update").password).toBe("请输入密码");
  });

  it("rejects out-of-range and non-integer ports", () => {
    const message = "端口必须在 1–65535 之间";
    expect(validateSessionForm({ ...validForm(), port: "0" }, "create").port).toBe(message);
    expect(validateSessionForm({ ...validForm(), port: "65536" }, "create").port).toBe(message);
    expect(validateSessionForm({ ...validForm(), port: "22.5" }, "create").port).toBe(message);
    expect(validateSessionForm({ ...validForm(), port: "abc" }, "create").port).toBe(message);
  });

  it("accepts a fully valid password form", () => {
    expect(validateSessionForm(validForm(), "create")).toEqual({});
  });
});

describe("toSessionFormDto", () => {
  it("maps valid state to the SessionForm DTO with parsed numbers", () => {
    const dto = toSessionFormDto(validForm());
    expect(dto.name).toBe("prod-web-01");
    expect(dto.host).toBe("10.0.0.5");
    expect(dto.user).toBe("deploy");
    expect(dto.port).toBe(22);
    expect(dto.authType).toBe("password");
    expect(dto.password).toBe("qs-test-password");
    expect(dto.clearPassword).toBe(false);
  });

  it("omits password when blank so the backend keeps the existing secret", () => {
    const dto = toSessionFormDto({ ...validForm(), password: "" });
    expect(dto.password).toBeUndefined();
  });

  it("omits passphrase when key auth has an empty passphrase", () => {
    const form: SessionFormState = {
      ...validForm(),
      authType: "key",
      keyPath: "C:/keys/id_ed25519",
      passphrase: "",
    };
    const dto = toSessionFormDto(form);
    expect(dto.passphrase).toBeUndefined();
    expect(dto.keyPath).toBe("C:/keys/id_ed25519");
  });

  it("preserves forwards, network and terminal fields", () => {
    const forwards: ForwardForm[] = [
      {
        type: "local",
        bind: "127.0.0.1",
        localPort: 8080,
        remoteHost: "db.internal",
        remotePort: 3306,
        enabled: true,
      },
    ];
    const form: SessionFormState = {
      ...validForm(),
      forwards,
      proxyType: "http",
      proxyHost: "proxy.local",
      proxyPort: "3128",
      jumpHost: "jump@gateway:22",
      keepalive: 45,
      timeout: 15,
      autoReconnect: false,
      defaultPath: "/srv/app",
      startCommand: "bash",
      logEnabled: false,
      tags: ["web", "prod"],
      note: "生产 Web",
      color: "green",
      favorite: true,
    };
    const dto = toSessionFormDto(form);
    expect(dto.forwards).toEqual(forwards);
    expect(dto.proxyType).toBe("http");
    expect(dto.proxyHost).toBe("proxy.local");
    expect(dto.proxyPort).toBe(3128);
    expect(dto.jumpHost).toBe("jump@gateway:22");
    expect(dto.keepalive).toBe(45);
    expect(dto.timeout).toBe(15);
    expect(dto.autoReconnect).toBe(false);
    expect(dto.defaultPath).toBe("/srv/app");
    expect(dto.startCommand).toBe("bash");
    expect(dto.logEnabled).toBe(false);
    expect(dto.tags).toEqual(["web", "prod"]);
    expect(dto.note).toBe("生产 Web");
    expect(dto.color).toBe("green");
    expect(dto.favorite).toBe(true);
  });
});

describe("formStateFromSession", () => {
  it("preserves forwards, network and terminal fields from an existing session", () => {
    const expectedForwards: ForwardForm[] = [
      {
        type: "remote",
        bind: "0.0.0.0",
        localPort: 9000,
        remoteHost: "app",
        remotePort: 80,
        enabled: false,
      },
    ];
    const session = makeSession({
      proxyType: "socks5",
      proxyHost: "socks.local",
      proxyPort: 1080,
      jumpHost: "jump@gateway:22",
      keepalive: 60,
      timeout: 20,
      autoReconnect: false,
      defaultPath: "/home/deploy",
      startCommand: "tmux",
      logEnabled: false,
      tags: ["db", "backup"],
      note: "数据库",
      color: "amber",
      favorite: true,
      forwards: [{ ...expectedForwards[0], id: "fw-1" }],
    });
    const state = formStateFromSession(session);
    expect(state.forwards).toEqual(expectedForwards);
    expect(state.proxyType).toBe("socks5");
    expect(state.proxyHost).toBe("socks.local");
    expect(state.proxyPort).toBe("1080");
    expect(state.jumpHost).toBe("jump@gateway:22");
    expect(state.keepalive).toBe(60);
    expect(state.timeout).toBe(20);
    expect(state.autoReconnect).toBe(false);
    expect(state.defaultPath).toBe("/home/deploy");
    expect(state.startCommand).toBe("tmux");
    expect(state.logEnabled).toBe(false);
    expect(state.tags).toEqual(["db", "backup"]);
    expect(state.color).toBe("amber");
    expect(state.favorite).toBe(true);
    expect(state.password).toBe("");
    expect(state.credentialState).toBe("present");
    expect(state.savedAuthType).toBe("password");
  });
});
