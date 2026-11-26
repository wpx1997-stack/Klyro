import { describe, expect, it } from "vitest";
import type { Session } from "../ipc/types";
import {
  createFormDefaults,
  formStateFromSession,
  forwardBindWarning,
  isLoopbackBind,
  toForwardDto,
  toSessionFormDto,
  toTestConnectionRequest,
  validateJumpChain,
  validateSessionForm,
  validateTestConnection,
  type ForwardFormState,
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
    proxyUsername: null,
    jumpHost: null,
    jumpSessions: [],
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
    proxyCredentialState: "not_required",
    ...overrides,
  };
}

describe("createFormDefaults", () => {
  it("defaults session logging off for new sessions", () => {
    expect(createFormDefaults().logEnabled).toBe(false);
  });
});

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

  it("allows a blank password on update when the credential store is unavailable", () => {
    const form: SessionFormState = {
      ...validForm(),
      credentialState: "unavailable",
      password: "",
    };
    expect(validateSessionForm(form, "update").password).toBeUndefined();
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

describe("network validation", () => {
  it("requires proxy host and port for http/socks5", () => {
    for (const proxyType of ["http", "socks5"] as const) {
      const form = { ...validForm(), proxyType, proxyHost: "", proxyPort: "" };
      const errors = validateSessionForm(form, "create");
      expect(errors.proxyHost).toBe("请输入代理主机");
      expect(errors.proxyPort).toBe("请输入代理端口");
    }
  });

  it("skips proxy fields for direct connections", () => {
    const form = { ...validForm(), proxyType: "none" as const, proxyHost: "", proxyPort: "" };
    expect(validateSessionForm(form, "create").proxyHost).toBeUndefined();
    expect(validateSessionForm(form, "create").proxyPort).toBeUndefined();
  });

  it("rejects invalid proxy ports, keepalive and timeout", () => {
    const form = {
      ...validForm(),
      proxyType: "http" as const,
      proxyHost: "proxy.local",
      proxyPort: "70000",
      keepalive: 0,
      timeout: 121,
    };
    const errors = validateSessionForm(form, "create");
    expect(errors.proxyPort).toBe("代理端口必须在 1–65535 之间");
    expect(errors.keepalive).toBe("Keepalive 必须在 1–3600 秒之间");
    expect(errors.timeout).toBe("超时必须在 1–120 秒之间");
  });

  it("validates the saved-session jump chain", () => {
    expect(validateJumpChain([""])).toBe("请选择跳板机会话");
    expect(validateJumpChain(["a", "a"])).toBe("跳板机不能重复");
    expect(validateJumpChain(["s-1"], "s-1")).toBe("不能把当前会话设为跳板机");
    expect(validateJumpChain(Array.from({ length: 11 }, (_, i) => `j-${i}`))).toBe(
      "跳板机最多 10 跳",
    );
    expect(validateJumpChain(["j-1", "j-2"])).toBeUndefined();
  });

  it("warns only for non-loopback forward binds", () => {
    expect(isLoopbackBind("127.0.0.1")).toBe(true);
    expect(isLoopbackBind("127.10.0.2")).toBe(true);
    expect(isLoopbackBind("localhost")).toBe(true);
    expect(isLoopbackBind("::1")).toBe(true);
    expect(isLoopbackBind("0.0.0.0")).toBe(false);
    expect(isLoopbackBind("192.168.1.10")).toBe(false);
    expect(forwardBindWarning("local", "0.0.0.0")).toContain("局域网内其他设备");
    expect(forwardBindWarning("socks5", "0.0.0.0")).toContain("局域网内其他设备");
    expect(forwardBindWarning("remote", "0.0.0.0")).toContain("远端服务器");
    expect(forwardBindWarning("local", "127.0.0.1")).toBeNull();
  });
});

describe("forward validation", () => {
  function forward(overrides: Partial<ForwardFormState> = {}): ForwardFormState {
    return {
      type: "local",
      bind: "127.0.0.1",
      localPort: "8080",
      remoteHost: "db.internal",
      remotePort: "3306",
      enabled: true,
      ...overrides,
    };
  }

  it("requires bind and a valid local port", () => {
    const missingBind = validateSessionForm(
      { ...validForm(), forwards: [forward({ bind: "" })] },
      "create",
    );
    expect(missingBind.forwards).toContain("请输入绑定地址");

    const badPort = validateSessionForm(
      { ...validForm(), forwards: [forward({ localPort: "0" })] },
      "create",
    );
    expect(badPort.forwards).toContain("本地端口必须在 1–65535");
  });

  it("requires remote host and port for local and remote rules", () => {
    for (const type of ["local", "remote"] as const) {
      const noHost = validateSessionForm(
        { ...validForm(), forwards: [forward({ type, remoteHost: "" })] },
        "create",
      );
      expect(noHost.forwards).toContain("请输入远端主机");

      const noPort = validateSessionForm(
        { ...validForm(), forwards: [forward({ type, remotePort: "" })] },
        "create",
      );
      expect(noPort.forwards).toContain("请输入远端端口");
    }
  });

  it("only requires bind and local port for socks5 rules", () => {
    const form = {
      ...validForm(),
      forwards: [forward({ type: "socks5" as const, remoteHost: "", remotePort: "" })],
    };
    expect(validateSessionForm(form, "create")).toEqual({});
  });

  it("accepts a complete forwarding rule", () => {
    expect(validateSessionForm({ ...validForm(), forwards: [forward()] }, "create")).toEqual({});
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

  it("does not send the password while key auth is selected", () => {
    const form: SessionFormState = {
      ...validForm(),
      authType: "key",
      keyPath: "C:/keys/id_ed25519",
      password: "stale-password",
      passphrase: "phrase",
    };
    const dto = toSessionFormDto(form);
    expect(dto).not.toHaveProperty("password");
    expect(dto.passphrase).toBe("phrase");
    expect(dto.clearPassword).toBe(false);
  });

  it("does not send the passphrase while password auth is selected", () => {
    const form: SessionFormState = {
      ...validForm(),
      authType: "password",
      password: "secret",
      passphrase: "stale-passphrase",
    };
    const dto = toSessionFormDto(form);
    expect(dto.password).toBe("secret");
    expect(dto).not.toHaveProperty("passphrase");
    expect(dto.clearPassphrase).toBe(false);
  });

  it("omits blank proxy passwords and only clears an active proxy", () => {
    const form: SessionFormState = {
      ...validForm(),
      proxyType: "http",
      proxyHost: "proxy.local",
      proxyPort: "3128",
      proxyUsername: "proxy-user",
      proxyPassword: "",
      proxyCredentialState: "present",
    };
    const blank = toSessionFormDto(form);
    expect(blank.proxyPassword).toBeUndefined();
    expect(blank.clearProxyPassword).toBe(false);

    const cleared = toSessionFormDto({
      ...form,
      clearProxyPassword: true,
    });
    expect(cleared.clearProxyPassword).toBe(true);

    const disabled = toSessionFormDto({
      ...form,
      proxyType: "none",
      proxyPassword: "stale",
      clearProxyPassword: true,
    });
    expect(disabled.proxyHost).toBeNull();
    expect(disabled.proxyPort).toBeNull();
    expect(disabled.proxyUsername).toBeNull();
    expect(disabled.proxyPassword).toBeUndefined();
    expect(disabled.clearProxyPassword).toBe(false);
  });

  it("preserves forwards, network and terminal fields", () => {
    const forwards: ForwardFormState[] = [
      {
        type: "local",
        bind: "127.0.0.1",
        localPort: "8080",
        remoteHost: "db.internal",
        remotePort: "3306",
        enabled: true,
      },
    ];
    const form: SessionFormState = {
      ...validForm(),
      forwards,
      proxyType: "http",
      proxyHost: "proxy.local",
      proxyPort: "3128",
      proxyUsername: "proxy-user",
      proxyPassword: "proxy-secret",
      jumpHost: "jump@gateway:22",
      jumpSessions: ["j-1", "j-2"],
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
    expect(dto.forwards).toEqual([
      {
        type: "local",
        bind: "127.0.0.1",
        localPort: 8080,
        remoteHost: "db.internal",
        remotePort: 3306,
        enabled: true,
      },
    ]);
    expect(dto.proxyType).toBe("http");
    expect(dto.proxyHost).toBe("proxy.local");
    expect(dto.proxyPort).toBe(3128);
    expect(dto.proxyUsername).toBe("proxy-user");
    expect(dto.proxyPassword).toBe("proxy-secret");
    expect(dto.jumpHost).toBe("jump@gateway:22");
    expect(dto.jumpSessions).toEqual(["j-1", "j-2"]);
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

describe("connection test request", () => {
  it("builds the request from connection fields without save-only requirements", () => {
    const form: SessionFormState = {
      ...validForm(),
      name: "",
      password: "",
      proxyType: "http",
      proxyHost: "proxy.local",
      proxyPort: "3128",
      proxyUsername: "proxy-user",
      proxyPassword: "proxy-secret",
      jumpSessions: ["j-1", "j-2"],
      timeout: 15,
    };
    expect(toTestConnectionRequest(form, "s-1")).toEqual({
      sessionId: "s-1",
      host: "10.0.0.5",
      port: 22,
      user: "deploy",
      authType: "password",
      timeoutSeconds: 15,
      proxyType: "http",
      proxyHost: "proxy.local",
      proxyPort: 3128,
      proxyUsername: "proxy-user",
      proxyPassword: "proxy-secret",
      jumpSessions: ["j-1", "j-2"],
      trustedHosts: [],
    });
  });

  it("includes typed secrets and the key path for key auth", () => {
    const form: SessionFormState = {
      ...validForm(),
      authType: "key",
      keyPath: " C:/keys/id_ed25519 ",
      password: "ignored",
      passphrase: "phrase",
    };
    const request = toTestConnectionRequest(form);
    expect(request.authType).toBe("key");
    expect(request.keyPath).toBe("C:/keys/id_ed25519");
    expect(request.passphrase).toBe("phrase");
    expect(request.password).toBeUndefined();
    expect(request.sessionId).toBeUndefined();
  });

  it("does not require save-only fields but still requires connection fields", () => {
    const form: SessionFormState = {
      ...validForm(),
      name: "",
      host: "",
      port: "0",
      user: "",
      password: "",
    };
    expect(validateTestConnection(form, "create")).toEqual({
      host: "请输入主机地址",
      port: "端口必须在 1–65535 之间",
      user: "请输入用户名",
      password: "请输入密码",
    });
  });

  it("allows a blank password for an edited session with a stored credential", () => {
    const form: SessionFormState = { ...validForm(), password: "", credentialState: "present" };
    expect(validateTestConnection(form, "update").password).toBeUndefined();
  });

  it("requires a new password when the edited credential is missing", () => {
    const form: SessionFormState = { ...validForm(), password: "", credentialState: "missing" };
    expect(validateTestConnection(form, "update").password).toBe("请输入密码");
  });

  it("allows a blank password for a connection test when the vault is unavailable", () => {
    const form: SessionFormState = {
      ...validForm(),
      password: "",
      credentialState: "unavailable",
    };
    expect(validateTestConnection(form, "update").password).toBeUndefined();
  });

  it("requires a key path but not a passphrase for key auth", () => {
    const form: SessionFormState = {
      ...validForm(),
      authType: "key",
      keyPath: "",
      passphrase: "",
    };
    const errors = validateTestConnection(form, "create");
    expect(errors.keyPath).toBe("请选择或输入私钥路径");
    expect("passphrase" in errors).toBe(false);
  });

  it("requires a proxy username when a proxy password is typed", () => {
    const form: SessionFormState = {
      ...validForm(),
      proxyType: "http",
      proxyHost: "proxy.local",
      proxyPort: "3128",
      proxyUsername: "",
      proxyPassword: "secret",
    };
    expect(validateSessionForm(form, "create").proxyUsername).toBe(
      "使用代理密码时请填写用户名",
    );
  });

  it("flags an invalid timeout and proxy fields before testing", () => {
    const form: SessionFormState = {
      ...validForm(),
      timeout: 0,
      proxyType: "http",
      proxyHost: "",
      proxyPort: "",
    };
    const errors = validateTestConnection(form, "create");
    expect(errors.timeout).toBe("超时必须在 1–120 秒之间");
    expect(errors.proxyHost).toBe("请输入代理主机");
    expect(errors.proxyPort).toBe("请输入代理端口");
  });
});

describe("toForwardDto", () => {
  it("parses string ports and trims text fields", () => {
    const dto = toForwardDto({
      type: "local",
      bind: " 127.0.0.1 ",
      localPort: "8080",
      remoteHost: " db.internal ",
      remotePort: "3306",
      enabled: false,
    });
    expect(dto).toEqual({
      type: "local",
      bind: "127.0.0.1",
      localPort: 8080,
      remoteHost: "db.internal",
      remotePort: 3306,
      enabled: false,
    });
  });

  it("drops remote host and port for socks5 rules", () => {
    const dto = toForwardDto({
      type: "socks5",
      bind: "127.0.0.1",
      localPort: "1080",
      remoteHost: "ignored",
      remotePort: "9999",
      enabled: true,
    });
    expect(dto.remoteHost).toBeNull();
    expect(dto.remotePort).toBeNull();
  });
});

describe("tab state", () => {
  it("keeps values across tab switches", () => {
    const state: SessionFormState = {
      ...validForm(),
      tab: "network",
      forwards: [
        {
          type: "local" as const,
          bind: "127.0.0.1",
          localPort: "8080",
          remoteHost: "db.internal",
          remotePort: "3306",
          enabled: true,
        },
      ],
    };
    state.tab = "terminal";
    state.tab = "basic";
    expect(state.host).toBe("10.0.0.5");
    expect(state.forwards).toHaveLength(1);
    expect(state.forwards[0]?.localPort).toBe("8080");
  });
});

describe("formStateFromSession", () => {
  it("preserves forwards, network and terminal fields from an existing session", () => {
    const expectedForwards: ForwardFormState[] = [
      {
        type: "remote",
        bind: "0.0.0.0",
        localPort: "9000",
        remoteHost: "app",
        remotePort: "80",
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
      forwards: [
        {
          id: "fw-1",
          type: "remote",
          bind: "0.0.0.0",
          localPort: 9000,
          remoteHost: "app",
          remotePort: 80,
          enabled: false,
        },
      ],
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
