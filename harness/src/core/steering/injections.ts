import type { LLMMessage } from '@a5/sdk';
import type { SteeringItem } from './queue.js';

export interface SteeringInjectionRecord {
  session_id: string;
  turn_id: string;
  kind: 'insert' | 'replace';
  message_index: number;
  message: LLMMessage;
  items: SteeringItem[];
}

export class SteeringInjectionRecorder {
  private readonly byTurn = new Map<string, SteeringInjectionRecord[]>();

  record(record: SteeringInjectionRecord): void {
    const key = this.key(record.session_id, record.turn_id);
    const arr = this.byTurn.get(key);
    if (arr) {
      arr.push(record);
    } else {
      this.byTurn.set(key, [record]);
    }
  }

  drain(sessionId: string, turnId: string): SteeringInjectionRecord[] {
    const key = this.key(sessionId, turnId);
    const records = this.byTurn.get(key) ?? [];
    this.byTurn.delete(key);
    return records;
  }

  private key(sessionId: string, turnId: string): string {
    return `${sessionId}::${turnId}`;
  }
}
