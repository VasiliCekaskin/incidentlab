/**
 * Spend and abuse controls for the public demo, backed by one DynamoDB table
 * (pk = string, TTL attribute expiresAt).
 *
 * Budget: before a run we atomically *reserve* its worst-case cost (all token
 * limits used at the model's price) against today's budget, with a condition
 * that fails once the budget would be exceeded. After the run the reservation
 * is replaced by the actual cost. Concurrent runs can therefore never push
 * the day over the limit.
 *
 * Rate limit: fixed one-hour window per visitor, keyed by a salted SHA-256 of
 * the IP address (the IP itself is never stored), deleted by TTL.
 */
import { createHash } from 'node:crypto'
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager'
import { LIMITS } from '../config/limits'
import { EMBEDDING_MODEL, type ModelDef } from '../config/models'

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const table = () => {
  const t = process.env.TABLE_NAME
  if (!t) throw new Error('TABLE_NAME not set')
  return t
}
const day = () => new Date().toISOString().slice(0, 10)
const epoch = (msFromNow: number) => Math.floor((Date.now() + msFromNow) / 1000)

export function worstCaseCostUsd(m: ModelDef): number {
  return (LIMITS.maxRunInputTokens * m.inputPerM + LIMITS.maxRunOutputTokens * m.outputPerM + 20_000 * EMBEDDING_MODEL.inputPerM) / 1e6
}

export async function reserveBudget(amountUsd: number, dailyLimitUsd: number): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: { pk: `budget#${day()}` },
        UpdateExpression: 'ADD spentUsd :a SET expiresAt = :ttl',
        ConditionExpression: 'attribute_not_exists(spentUsd) OR spentUsd <= :max',
        ExpressionAttributeValues: { ':a': amountUsd, ':max': dailyLimitUsd - amountUsd, ':ttl': epoch(40 * 86_400_000) },
      }),
    )
    return true
  } catch (e) {
    if (e instanceof ConditionalCheckFailedException) return false
    throw e
  }
}

/** Replace a reservation with the actual cost (negative delta releases money). */
export async function settleBudget(reservedUsd: number, actualUsd: number, dayKey = day()): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: table(),
      Key: { pk: `budget#${dayKey}` },
      UpdateExpression: 'ADD spentUsd :d, runs :one',
      ExpressionAttributeValues: { ':d': actualUsd - reservedUsd, ':one': 1 },
    }),
  )
}

export async function budgetStatus(): Promise<{ day: string; spentUsd: number; runs: number }> {
  const res = await ddb.send(new GetCommand({ TableName: table(), Key: { pk: `budget#${day()}` } }))
  return { day: day(), spentUsd: Number(res.Item?.spentUsd ?? 0), runs: Number(res.Item?.runs ?? 0) }
}

let salt: Promise<string> | undefined
function hashSalt(): Promise<string> {
  salt ??= (async () => {
    const arn = process.env.SALT_SECRET_ARN
    if (!arn) throw new Error('SALT_SECRET_ARN not set')
    const res = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: arn }))
    return res.SecretString ?? ''
  })()
  salt.catch(() => (salt = undefined))
  return salt
}

export async function visitorKey(ip: string): Promise<string> {
  return createHash('sha256').update(`${await hashSalt()}|${ip}`).digest('hex').slice(0, 32)
}

/** Returns remaining runs this hour, or -1 when the limit is reached. */
export async function takeRateToken(visitor: string, perHour: number): Promise<number> {
  const hour = new Date().toISOString().slice(0, 13)
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: { pk: `rate#${visitor}#${hour}` },
        UpdateExpression: 'ADD n :one SET expiresAt = :ttl',
        ConditionExpression: 'attribute_not_exists(n) OR n < :max',
        ExpressionAttributeValues: { ':one': 1, ':max': perHour, ':ttl': epoch(2 * 3_600_000) },
        ReturnValues: 'UPDATED_NEW',
      }),
    )
    return perHour - Number(res.Attributes?.n ?? perHour)
  } catch (e) {
    if (e instanceof ConditionalCheckFailedException) return -1
    throw e
  }
}

/** "1.2.3.4:5678" or "2001:db8::1:5678" → address without port. */
export function viewerIp(header: string | undefined, fallback: string): string {
  if (!header) return fallback
  const i = header.lastIndexOf(':')
  return i > 0 ? header.slice(0, i) : header
}
