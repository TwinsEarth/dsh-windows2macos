/**
 * 认证适配层（§3.4）。
 *
 * 签名校验只调用 W1 `src/relay/auth/signature.mjs`：基准串构造、body 摘要、nonce 滑窗、
 * 时钟偏移判定全部由 W1 完成；本文件不自己拼基准串、不自己算 body 摘要、不引入第二套
 * 签名格式。W1 失败码在此映射为 collab 对外码（§3.4 表）。
 */

import { createSignatureAuth, createNonceCache, AUTH_FAILURE_CODES } from '../relay/auth/signature.mjs';

/** W1 验签失败码 → collab 对外认证码。 */
const CODE_MAP = Object.freeze({
  [AUTH_FAILURE_CODES.SIGNATURE_REQUIRED]: 'UNAUTHORIZED',
  [AUTH_FAILURE_CODES.SIGNATURE_INCOMPLETE]: 'UNAUTHORIZED',
  [AUTH_FAILURE_CODES.SIGNATURE_BAD_TIMESTAMP]: 'UNAUTHORIZED',
  [AUTH_FAILURE_CODES.SIGNATURE_BAD_NONCE]: 'UNAUTHORIZED',
  [AUTH_FAILURE_CODES.KEY_UNKNOWN]: 'UNAUTHORIZED',
  [AUTH_FAILURE_CODES.KEY_REVOKED]: 'UNAUTHORIZED',
  [AUTH_FAILURE_CODES.OPERATOR_REQUIRED]: 'UNAUTHORIZED',
  [AUTH_FAILURE_CODES.BEARER_TOKEN_RETIRED]: 'UNAUTHORIZED',
  [AUTH_FAILURE_CODES.SIGNATURE_BAD]: 'SIGNATURE_INVALID',
  [AUTH_FAILURE_CODES.SIGNATURE_MALFORMED]: 'SIGNATURE_INVALID',
  [AUTH_FAILURE_CODES.SIGNATURE_VERSION_UNSUPPORTED]: 'SIGNATURE_INVALID',
  [AUTH_FAILURE_CODES.SIGNATURE_REPLAY]: 'NONCE_REPLAYED',
  [AUTH_FAILURE_CODES.SIGNATURE_SKEW]: 'CLOCK_SKEW',
});

/**
 * @param {{members: {getPublicKey:(id:string)=>string|null, isRevoked:(id:string)=>boolean,
 *   getRole:(id:string)=>string}, operatorKeys: {getOperatorPublicKey:(id:string)=>string|null,
 *   isRevoked?:(id:string)=>boolean}, fleetId?:string|null, now?:()=>number,
 *   skewSeconds?:number, requireSignature?:boolean, nonces?:import('../relay/auth/signature.mjs').NonceCache}} deps
 */
export function createAuthMiddleware(deps = {}) {
  const nonces = deps.nonces ?? createNonceCache();
  const auth = createSignatureAuth({
    members: deps.members,
    operatorKeys: deps.operatorKeys ?? { getOperatorPublicKey: () => null, isRevoked: () => false },
    nonces,
    fleetId: deps.fleetId ?? null,
    now: deps.now,
    skewSeconds: deps.skewSeconds,
    requireSignature: deps.requireSignature ?? true,
  });

  /**
   * @param {{headers:object, method:string, path:string, body?:string|Buffer}} request
   * @returns {{ok:true, principal:object} | {ok:false, status:number, code:string, error?:string}}
   */
  function authenticate(request) {
    const result = auth.verifyRequest(request);
    if (result.ok !== true) {
      const code = CODE_MAP[result.code] ?? 'UNAUTHORIZED';
      return { ok: false, status: result.status ?? 401, code, error: result.error };
    }

    const actor = result.actor;
    const machineId = actor.machine_id ?? actor.actor_id;
    const publicKeyPem =
      deps.members?.getPublicKey?.(machineId) ??
      deps.operatorKeys?.getOperatorPublicKey?.(machineId) ??
      '';
    const role = actor.actor_kind === 'operator'
      ? 'operator'
      : (deps.members?.getRole?.(machineId) ?? 'worker');

    return {
      ok: true,
      principal: {
        machineId,
        publicKeyPem,
        fleetId: actor.fleet_id ?? null,
        role,
        actorKind: actor.actor_kind,
      },
    };
  }

  return { authenticate, nonces };
}
