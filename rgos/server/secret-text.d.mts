export type FoundSecret = { value: string; variable?: string; named: boolean; kind: string }
export function findSecrets(text: string, asked?: string[]): FoundSecret[]
export function hasSecret(text: string, asked?: string[]): boolean
export function askedIn(text: unknown): string[]
export function keyLines(text: string): boolean
export function hasPrivateKey(text: string): boolean
export function savedReference(variable: string): string
