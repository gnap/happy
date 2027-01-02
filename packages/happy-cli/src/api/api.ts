import axios from 'axios'
import { logger } from '@/ui/logger'
import type { AgentState, CreateSessionResponse, Metadata, Session, Machine, MachineMetadata, DaemonState } from '@/api/types'
import { sanitizeSessionMetadataForApp } from '@/api/types';
import { ApiSessionClient } from './apiSession';
import { ApiMachineClient } from './apiMachine';
import { decodeBase64, encodeBase64, getRandomBytes, encrypt, decrypt, libsodiumEncryptForPublicKey } from './encryption';
import { PushNotificationClient } from './pushNotifications';
import { configuration, serverHttpsAgent } from '@/configuration';
import chalk from 'chalk';
import { Credentials } from '@/persistence';
import { connectionState, networkErrorCode } from '@/utils/serverConnectionErrors';
import { persistSessionKey, readSessionKey } from './sessionKeyPersistence';
import { loadSessionBinding, saveSessionBinding } from './sessionBinding';
import { resolveSessionUid } from './sessionUid';
import { markSessionCreateRegistered, writeSessionCreateRecord } from './sessionCreateRecord';

export class ApiClient {

  static async create(credential: Credentials) {
    return new ApiClient(credential);
  }

  private readonly credential: Credentials;
  private readonly pushClient: PushNotificationClient;

  private constructor(credential: Credentials) {
    this.credential = credential
    this.pushClient = new PushNotificationClient(credential.token, configuration.serverUrl)
  }

  /**
   * Resolve the content key a session with this tag must encrypt with.
   *
   * Single source of truth: the offline path calls this too, and if the two ever disagreed
   * the messages queued offline would be undecryptable once the server came back.
   *
   * For `dataKey` the key is persisted BEFORE the create request. The server only ever sees
   * it wrapped, so the CLI is the sole owner of the plaintext -- leaving it in memory means
   * a failed create (or a process death) loses it, taking everything encrypted with it.
   * Persisting here is also what lets a session that starts offline still encrypt.
   *
   * `legacy` sessions are not persisted: their key is the account secret, already in
   * `access.key`, and a second copy would widen its exposure for no benefit.
   */
  resolveSessionEncryption(
    tag: string,
    existingKey?: Uint8Array,
  ): { encryptionKey: Uint8Array; encryptionVariant: 'legacy' | 'dataKey' } {
    if (this.credential.encryption.type === 'dataKey') {
      // The tag-keyed file is canonical: the daemon mints it before spawning a child so the
      // accepted answer can carry a key the App can decrypt, and the child must use that same
      // key rather than a caller-provided legacy copy. Only mint a new key when the tag has none.
      const encryptionKey = readSessionKey(tag) ?? existingKey ?? getRandomBytes(32);
      persistSessionKey(tag, encryptionKey);
      return { encryptionKey, encryptionVariant: 'dataKey' };
    }
    return { encryptionKey: this.credential.encryption.secret, encryptionVariant: 'legacy' };
  }

  /**
   * Create a new session or load existing one with the given tag
   */
  async getOrCreateSession(opts: {
    tag: string,
    /** Writer identity stamped onto outgoing envelopes as `site` (see `Session.site`). */
    site?: string,
    metadata: Metadata,
    state: AgentState | null,
    existingEncryptionKey?: Uint8Array
  }): Promise<Session | null> {

    // Resolve encryption key
    let dataEncryptionKey: Uint8Array | null = null;
    const { encryptionKey, encryptionVariant } = this.resolveSessionEncryption(opts.tag, opts.existingEncryptionKey);
    if (this.credential.encryption.type === 'dataKey') {
      // Derive and encrypt data encryption key
      // const contentDataKey = await deriveKey(this.secret, 'Happy EnCoder', ['content']);
      // const publicKey = libsodiumPublicKeyFromSecretKey(contentDataKey);
      let encryptedDataKey = libsodiumEncryptForPublicKey(encryptionKey, this.credential.encryption.publicKey);
      dataEncryptionKey = new Uint8Array(encryptedDataKey.length + 1);
      dataEncryptionKey.set([0], 0); // Version byte
      dataEncryptionKey.set(encryptedDataKey, 1); // Data key
    }

    // The creation transaction is durable before the network call. Everything below is already
    // ciphertext or a key wrapped for the account, so the daemon can replay it later without the
    // session's plaintext key — and without this process being alive.
    const metadataCiphertext = encodeBase64(encrypt(
      encryptionKey,
      encryptionVariant,
      sanitizeSessionMetadataForApp(opts.metadata) as Metadata,
    ));
    const agentStateCiphertext = opts.state
      ? encodeBase64(encrypt(encryptionKey, encryptionVariant, opts.state))
      : null;
    const wrappedDataKey = dataEncryptionKey ? encodeBase64(dataEncryptionKey) : null;
    const sessionUid = resolveSessionUid(opts.tag);
    writeSessionCreateRecord({
      tag: opts.tag,
      sessionUid,
      ...(opts.site !== undefined ? { site: opts.site } : {}),
      metadata: metadataCiphertext,
      metadataVersion: 0,
      agentState: agentStateCiphertext,
      agentStateVersion: 0,
      dataEncryptionKey: wrappedDataKey,
      localId: opts.tag,
      createdAt: Date.now(),
    });

    // Create session
    try {
      const response = await axios.post<CreateSessionResponse>(
        `${configuration.serverUrl}/v1/sessions`,
        {
          tag: opts.tag,
          metadata: metadataCiphertext,
          agentState: agentStateCiphertext,
          dataEncryptionKey: wrappedDataKey,
        },
        {
          headers: {
            'Authorization': `Bearer ${this.credential.token}`,
            'Content-Type': 'application/json'
          },
          timeout: 60000,
          // A real bound, unlike `timeout`: it also covers DNS and connection setup.
          signal: AbortSignal.timeout(60000),
          httpsAgent: serverHttpsAgent,
        }
      )

      logger.debug(`Session created/loaded: ${response.data.session.id} (tag: ${opts.tag})`)
      let raw = response.data.session;
      // The creation record's purpose is to be replayed by the daemon when this process never
      // reached the server. Once the server has answered, mark it so the registrar does not
      // POST the same create on every tick.
      markSessionCreateRegistered(opts.tag, raw.id);
      saveSessionBinding(opts.tag, {
        id: raw.id,
        metadata: raw.metadata,
        metadataVersion: raw.metadataVersion,
        agentState: raw.agentState ?? null,
        agentStateVersion: raw.agentStateVersion,
      });
      const decryptedMetadata = decrypt(encryptionKey, encryptionVariant, decodeBase64(raw.metadata));
      let session: Session = {
        id: raw.id,
        tag: opts.tag,
        site: opts.site,
        sessionUid,
        serverSessionId: raw.id,
        seq: raw.seq,
        metadata: decryptedMetadata,
        metadataVersion: raw.metadataVersion,
        agentState: raw.agentState ? decrypt(encryptionKey, encryptionVariant, decodeBase64(raw.agentState)) : null,
        agentStateVersion: raw.agentStateVersion,
        encryptionKey: encryptionKey,
        encryptionVariant: encryptionVariant
      }
      return {
        ...session,
        metadata: session.metadata ? (sanitizeSessionMetadataForApp(session.metadata) as Metadata) : session.metadata,
        requestedMetadata: opts.metadata,
      };
    } catch (error) {
      logger.debug('[API] [ERROR] Failed to get or create session:', error);

      // Check if it's a connection error. The code may be nested under `cause` when a fetch/axios
      // wrapper preserved only a message; a DNS `ETIMEOUT` is exactly that shape.
      const errorCode = networkErrorCode(error);
      if (errorCode) {
        connectionState.fail({
          operation: 'Session creation',
          caller: 'api.getOrCreateSession',
          errorCode,
          url: `${configuration.serverUrl}/v1/sessions`
        });
        return null;
      }

      // Handle 404 gracefully - server endpoint may not be available yet
      const is404Error = (
        (axios.isAxiosError(error) && error.response?.status === 404) ||
        (error && typeof error === 'object' && 'response' in error && (error as any).response?.status === 404)
      );
      if (is404Error) {
        connectionState.fail({
          operation: 'Session creation',
          errorCode: '404',
          url: `${configuration.serverUrl}/v1/sessions`
        });
        return null;
      }

      // Handle 5xx server errors - use offline mode with auto-reconnect
      if (axios.isAxiosError(error) && error.response?.status) {
        const status = error.response.status;
        if (status >= 500) {
          connectionState.fail({
            operation: 'Session creation',
            errorCode: String(status),
            url: `${configuration.serverUrl}/v1/sessions`,
            details: ['Server encountered an error, will retry automatically']
          });
          return null;
        }
      }

      throw new Error(`Failed to get or create session: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Rebuild a session from what the server last said about this tag, without asking it.
   *
   * Everything the CLI owns (tag, site, key) is resolved locally; the rest comes from the binding
   * saved by the last successful `getOrCreateSession`. Returns null when there is no binding or it
   * cannot be read with the current key -- both mean "this tag has not been through the server
   * yet", and the caller falls back to waiting for it.
   *
   * `seq` is 0 and meaningless here: "resume from now" is the server's to say, so the client built
   * from this must be told to hold server ingest until the real create answers.
   */
  loadCachedSession(opts: {
    tag: string,
    site?: string,
    metadata: Metadata,
    existingEncryptionKey?: Uint8Array,
  }): Session | null {
    const binding = loadSessionBinding(opts.tag);
    if (!binding) {
      return null;
    }
    // A cached binding is proof the server already named this tag; keep the creation record's
    // replay marker in step so the daemon does not POST the create again.
    markSessionCreateRegistered(opts.tag, binding.id);
    const { encryptionKey, encryptionVariant } = this.resolveSessionEncryption(opts.tag, opts.existingEncryptionKey);
    try {
      const metadata = decrypt(encryptionKey, encryptionVariant, decodeBase64(binding.metadata));
      if (!metadata) {
        return null;
      }
      const agentState = binding.agentState
        ? decrypt(encryptionKey, encryptionVariant, decodeBase64(binding.agentState))
        : null;
      const sessionUid = typeof (metadata as { sessionUid?: unknown } | null)?.sessionUid === 'string'
        ? (metadata as { sessionUid: string }).sessionUid
        : undefined;
      return {
        id: binding.id,
        tag: opts.tag,
        site: opts.site,
        ...(sessionUid !== undefined ? { sessionUid } : {}),
        serverSessionId: binding.id,
        seq: 0,
        metadata: sanitizeSessionMetadataForApp(metadata) as Metadata,
        metadataVersion: binding.metadataVersion,
        agentState,
        agentStateVersion: binding.agentStateVersion,
        encryptionKey,
        encryptionVariant,
        requestedMetadata: opts.metadata,
      };
    } catch (error) {
      logger.debug('[API] Cached session binding unusable; will wait for the server', { tag: opts.tag, error: String(error) });
      return null;
    }
  }

  /**
   * A session that exists locally before the server has named it.
   *
   * The identity this returns is the client-owned one: `id` is the public `sessionUid` (stable
   * across the later server-id adoption), `tag`/`site`/key are the CLI's, and the metadata/state
   * are the local values the runner just built. The server id is deliberately absent; the caller
   * reports this as `localFirst`, and the daemon/LAN path must not wait for a server id. When the
   * server answers, `getOrCreateSession` supplies its id and the client adopts it as
   * `serverSessionId` without changing this address.
   */
  loadLocalSession(opts: {
    tag: string,
    site?: string,
    metadata: Metadata,
    state: AgentState | null,
    existingEncryptionKey?: Uint8Array,
  }): Session {
    const { encryptionKey, encryptionVariant } = this.resolveSessionEncryption(opts.tag, opts.existingEncryptionKey);
    const sessionUid = resolveSessionUid(opts.tag);
    const metadataCiphertext = encodeBase64(encrypt(
      encryptionKey,
      encryptionVariant,
      sanitizeSessionMetadataForApp(opts.metadata) as Metadata,
    ));
    const agentStateCiphertext = opts.state
      ? encodeBase64(encrypt(encryptionKey, encryptionVariant, opts.state))
      : null;
    let wrappedDataKey: string | null = null;
    if (this.credential.encryption.type === 'dataKey') {
      const encryptedDataKey = libsodiumEncryptForPublicKey(encryptionKey, this.credential.encryption.publicKey);
      const dataEncryptionKey = new Uint8Array(encryptedDataKey.length + 1);
      dataEncryptionKey.set([0], 0);
      dataEncryptionKey.set(encryptedDataKey, 1);
      wrappedDataKey = encodeBase64(dataEncryptionKey);
    }
    writeSessionCreateRecord({
      tag: opts.tag,
      sessionUid,
      ...(opts.site !== undefined ? { site: opts.site } : {}),
      metadata: metadataCiphertext,
      metadataVersion: 0,
      agentState: agentStateCiphertext,
      agentStateVersion: 0,
      dataEncryptionKey: wrappedDataKey,
      localId: opts.tag,
      createdAt: Date.now(),
    });
    return {
      id: sessionUid,
      tag: opts.tag,
      sessionUid,
      localFirst: true,
      site: opts.site,
      seq: 0,
      metadata: sanitizeSessionMetadataForApp(opts.metadata) as Metadata,
      metadataVersion: 0,
      agentState: opts.state,
      agentStateVersion: 0,
      encryptionKey,
      encryptionVariant,
      requestedMetadata: opts.metadata,
    };
  }

  /**
   * Register or update machine with the server
   * Returns the current machine state from the server with decrypted metadata and daemonState
   */
  async getOrCreateMachine(opts: {
    machineId: string,
    metadata: MachineMetadata,
    daemonState?: DaemonState,
  }): Promise<Machine> {

    // Resolve encryption key
    let dataEncryptionKey: Uint8Array | null = null;
    let encryptionKey: Uint8Array;
    let encryptionVariant: 'legacy' | 'dataKey';
    if (this.credential.encryption.type === 'dataKey') {
      // Encrypt data encryption key
      encryptionVariant = 'dataKey';
      encryptionKey = this.credential.encryption.machineKey;
      let encryptedDataKey = libsodiumEncryptForPublicKey(this.credential.encryption.machineKey, this.credential.encryption.publicKey);
      dataEncryptionKey = new Uint8Array(encryptedDataKey.length + 1);
      dataEncryptionKey.set([0], 0); // Version byte
      dataEncryptionKey.set(encryptedDataKey, 1); // Data key
    } else {
      // Legacy encryption
      encryptionKey = this.credential.encryption.secret;
      encryptionVariant = 'legacy';
    }

    // Helper to create minimal machine object for offline mode (DRY)
    const createMinimalMachine = (): Machine => ({
      id: opts.machineId,
      encryptionKey: encryptionKey,
      encryptionVariant: encryptionVariant,
      metadata: opts.metadata,
      metadataVersion: 0,
      daemonState: opts.daemonState || null,
      daemonStateVersion: 0,
    });

    // Create machine
    //
    // A named bound rather than `AbortSignal.timeout`: both abort kinds reach axios as the same
    // `ERR_CANCELED`, so an abort *this call* caused cannot be told apart from one caused outside
    // it — and the two mean different things. Naming it lets the catch below say which happened.
    const bound = new AbortController();
    const boundTimer = setTimeout(() => bound.abort(new Error('registration exceeded 60s')), 60_000);
    try {
      const response = await axios.post(
        `${configuration.serverUrl}/v1/machines`,
        {
          id: opts.machineId,
          metadata: encodeBase64(encrypt(encryptionKey, encryptionVariant, opts.metadata)),
          daemonState: opts.daemonState ? encodeBase64(encrypt(encryptionKey, encryptionVariant, opts.daemonState)) : undefined,
          dataEncryptionKey: dataEncryptionKey ? encodeBase64(dataEncryptionKey) : undefined
        },
        {
          headers: {
            'Authorization': `Bearer ${this.credential.token}`,
            'Content-Type': 'application/json'
          },
          timeout: 60000,
          // A real bound, unlike `timeout`: it also covers DNS and connection setup.
          signal: bound.signal,
          httpsAgent: serverHttpsAgent,
        }
      );


      const raw = response.data.machine;
      logger.debug(`[API] Machine ${opts.machineId} registered/updated with server`);

      // Return decrypted machine like we do for sessions
      const machine: Machine = {
        id: raw.id,
        encryptionKey: encryptionKey,
        encryptionVariant: encryptionVariant,
        metadata: raw.metadata ? decrypt(encryptionKey, encryptionVariant, decodeBase64(raw.metadata)) : null,
        metadataVersion: raw.metadataVersion || 0,
        daemonState: raw.daemonState ? decrypt(encryptionKey, encryptionVariant, decodeBase64(raw.daemonState)) : null,
        daemonStateVersion: raw.daemonStateVersion || 0,
      };
      clearTimeout(boundTimer);
      return machine;
    } catch (error) {
      // Said before anything else, because this is the one fact the error code cannot carry: an
      // abort this call caused itself arrives as the same `ERR_CANCELED` an outside cancellation
      // would, and "the server stopped answering" is a different problem from "the server refused".
      if (bound.signal.aborted) {
        logger.warn(`[API] Machine ${opts.machineId} registration hit its own 60s bound`);
      }
      // Handle connection errors gracefully
      const machineErrorCode = networkErrorCode(error);
      if (machineErrorCode) {
        connectionState.fail({
          operation: 'Machine registration',
          caller: 'api.getOrCreateMachine',
          errorCode: machineErrorCode,
          url: `${configuration.serverUrl}/v1/machines`
        });
        return createMinimalMachine();
      }

      // Handle 403/409 - server rejected request due to authorization conflict
      // This is NOT "server unreachable" - server responded, so don't use connectionState
      if (axios.isAxiosError(error) && error.response?.status) {
        const status = error.response.status;

        if (status === 403 || status === 409) {
          // Re-auth conflict: machine registered to old account, re-association not allowed
          console.log(chalk.yellow(
            `⚠️  Machine registration rejected by the server with status ${status}`
          ));
          console.log(chalk.yellow(
            `   → This machine ID is already registered to another account on the server`
          ));
          console.log(chalk.yellow(
            `   → This usually happens after re-authenticating with a different account`
          ));
          console.log(chalk.yellow(
            `   → Run 'happy doctor clean' to reset local state and generate a new machine ID`
          ));
          console.log(chalk.yellow(
            `   → Open a GitHub issue if this problem persists`
          ));
          return createMinimalMachine();
        }

        // Handle 5xx - server error, use offline mode with auto-reconnect
        if (status >= 500) {
          connectionState.fail({
            operation: 'Machine registration',
            errorCode: String(status),
            url: `${configuration.serverUrl}/v1/machines`,
            details: ['Server encountered an error, will retry automatically']
          });
          return createMinimalMachine();
        }

        // Handle 404 - endpoint may not be available yet
        if (status === 404) {
          connectionState.fail({
            operation: 'Machine registration',
            errorCode: '404',
            url: `${configuration.serverUrl}/v1/machines`
          });
          return createMinimalMachine();
        }
      }

      // For other errors, rethrow
      throw error;
    }
  }

  sessionSyncClient(
    session: Session,
    websocketOnly: boolean = true,
    opts?: { initialLastSeq?: number; serverCursorPending?: boolean },
  ): ApiSessionClient {
    return new ApiSessionClient(this.credential.token, session, websocketOnly, opts);
  }

  machineSyncClient(machine: Machine, websocketOnly: boolean = false): ApiMachineClient {
    return new ApiMachineClient(this.credential.token, machine, websocketOnly);
  }

  push(): PushNotificationClient {
    return this.pushClient;
  }

  /**
   * Register a vendor API token with the server
   * The token is sent as a JSON string - server handles encryption
   */
  async registerVendorToken(vendor: 'openai' | 'anthropic' | 'gemini', apiKey: any): Promise<void> {
    try {
      const response = await axios.post(
        `${configuration.serverUrl}/v1/connect/${vendor}/register`,
        {
          token: JSON.stringify(apiKey)
        },
        {
          headers: {
            'Authorization': `Bearer ${this.credential.token}`,
            'Content-Type': 'application/json'
          },
          timeout: 5000,
          // A real bound, unlike `timeout`: it also covers DNS and connection setup.
          signal: AbortSignal.timeout(5000),
          httpsAgent: serverHttpsAgent,
        }
      );

      if (response.status !== 200 && response.status !== 201) {
        throw new Error(`Server returned status ${response.status}`);
      }

      logger.debug(`[API] Vendor token for ${vendor} registered successfully`);
    } catch (error) {
      logger.debug(`[API] [ERROR] Failed to register vendor token:`, error);
      throw new Error(`Failed to register vendor token: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Get vendor API token from the server
   * Returns the token if it exists, null otherwise
   */
  /**
   * Fetch sessions updated since a given timestamp.
   * Used by daemon heartbeat to detect new messages on stopped sessions.
   * Returns minimal fields needed for auto-respawn decision.
   */
  async listChangedSessions(changedSince: number): Promise<Array<{
    id: string;
    seq: number;
    active: boolean;
    tag?: string;
    metadata?: string | null;
    metadataVersion?: number;
    agentState?: string | null;
    agentStateVersion?: number;
    dataEncryptionKey?: string | null;
    createdAt?: number;
    updatedAt?: number;
  }>> {
    try {
      const params: Record<string, string | number> = { limit: 200 };
      if (changedSince > 0) {
        params.changedSince = changedSince;
      }
      const response = await axios.get(
        `${configuration.serverUrl}/v2/sessions`,
        {
          params,
          headers: { Authorization: `Bearer ${this.credential.token}` },
          httpsAgent: serverHttpsAgent,
          timeout: 10000,
          // A real bound, unlike `timeout`: it also covers DNS and connection setup.
          signal: AbortSignal.timeout(10000),
        }
      );
      return (response.data.sessions ?? []).map((s: Record<string, unknown>) => ({
        id: String(s.id ?? ''),
        seq: Number(s.seq ?? 0),
        active: Boolean(s.active),
        ...(typeof s.tag === 'string' ? { tag: s.tag } : {}),
        ...(typeof s.metadata === 'string' || s.metadata === null ? { metadata: s.metadata as string | null } : {}),
        ...(typeof s.metadataVersion === 'number' ? { metadataVersion: s.metadataVersion } : {}),
        ...(typeof s.agentState === 'string' || s.agentState === null ? { agentState: s.agentState as string | null } : {}),
        ...(typeof s.agentStateVersion === 'number' ? { agentStateVersion: s.agentStateVersion } : {}),
        ...(typeof s.dataEncryptionKey === 'string' || s.dataEncryptionKey === null ? { dataEncryptionKey: s.dataEncryptionKey as string | null } : {}),
        ...(typeof s.createdAt === 'number' ? { createdAt: s.createdAt } : {}),
        ...(typeof s.updatedAt === 'number' ? { updatedAt: s.updatedAt } : {}),
      }));
    } catch (err) {
      logger.debug('[API] listChangedSessions error:', err);
      return [];
    }
  }

  /**
   * Get vendor API token from the server
   * Returns the token if it exists, null otherwise
   */
  async getVendorToken(vendor: 'openai' | 'anthropic' | 'gemini'): Promise<any | null> {
    try {
      const response = await axios.get(
        `${configuration.serverUrl}/v1/connect/${vendor}/token`,
        {
          headers: {
            'Authorization': `Bearer ${this.credential.token}`,
            'Content-Type': 'application/json'
          },
          timeout: 5000,
          // A real bound, unlike `timeout`: it also covers DNS and connection setup.
          signal: AbortSignal.timeout(5000),
          httpsAgent: serverHttpsAgent,
        }
      );

      if (response.status === 404) {
        logger.debug(`[API] No vendor token found for ${vendor}`);
        return null;
      }

      if (response.status !== 200) {
        throw new Error(`Server returned status ${response.status}`);
      }

      // Log raw response for debugging
      logger.debug(`[API] Raw vendor token response:`, {
        status: response.status,
        dataKeys: Object.keys(response.data || {}),
        hasToken: 'token' in (response.data || {}),
        tokenType: typeof response.data?.token,
      });

      // Token is returned as JSON string, parse it
      let tokenData: any = null;
      if (response.data?.token) {
        if (typeof response.data.token === 'string') {
          try {
            tokenData = JSON.parse(response.data.token);
          } catch (parseError) {
            logger.debug(`[API] Failed to parse token as JSON, using as string:`, parseError);
            tokenData = response.data.token;
          }
        } else if (response.data.token !== null) {
          // Token exists and is not null
          tokenData = response.data.token;
        } else {
          // Token is explicitly null - treat as not found
          logger.debug(`[API] Token is null for ${vendor}, treating as not found`);
          return null;
        }
      } else if (response.data && typeof response.data === 'object') {
        // Maybe the token is directly in response.data
        // But check if it's { token: null } - treat as not found
        if (response.data.token === null && Object.keys(response.data).length === 1) {
          logger.debug(`[API] Response contains only null token for ${vendor}, treating as not found`);
          return null;
        }
        tokenData = response.data;
      }
      
      // Final check: if tokenData is null or { token: null }, return null
      if (tokenData === null || (tokenData && typeof tokenData === 'object' && tokenData.token === null && Object.keys(tokenData).length === 1)) {
        logger.debug(`[API] Token data is null for ${vendor}`);
        return null;
      }
      
      logger.debug(`[API] Vendor token for ${vendor} retrieved successfully`, {
        tokenDataType: typeof tokenData,
        tokenDataKeys: tokenData && typeof tokenData === 'object' ? Object.keys(tokenData) : 'not an object',
      });
      return tokenData;
    } catch (error: any) {
      if (error.response?.status === 404) {
        logger.debug(`[API] No vendor token found for ${vendor}`);
        return null;
      }
      logger.debug(`[API] [ERROR] Failed to get vendor token:`, error);
      return null;
    }
  }
}
