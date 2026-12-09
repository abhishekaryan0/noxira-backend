import { EventEmitter } from "node:events";

class RealtimeBus extends EventEmitter {
  emitInboxEvent(customerId: string, event: string, payload: unknown) {
    this.emit(`inbox:${customerId}`, { event, payload, ts: Date.now() });
  }

  subscribeInbox(
    customerId: string,
    listener: (data: { event: string; payload: unknown; ts: number }) => void,
  ) {
    const channel = `inbox:${customerId}`;
    this.on(channel, listener);
    return () => this.off(channel, listener);
  }

  emitWidgetSessionEvent(sessionId: string, event: string, payload: unknown) {
    this.emit(`widget-session:${sessionId}`, { event, payload, ts: Date.now() });
  }

  subscribeWidgetSession(
    sessionId: string,
    listener: (data: { event: string; payload: unknown; ts: number }) => void,
  ) {
    const channel = `widget-session:${sessionId}`;
    this.on(channel, listener);
    return () => this.off(channel, listener);
  }

  emitNotificationEvent(customerId: string, recipientUserId: string, payload: unknown) {
    this.emit(`notifications:${customerId}:${recipientUserId}`, {
      event: "notification",
      payload,
      ts: Date.now(),
    });
  }

  subscribeNotifications(
    customerId: string,
    recipientUserId: string,
    listener: (data: { event: string; payload: unknown; ts: number }) => void,
  ) {
    const channel = `notifications:${customerId}:${recipientUserId}`;
    this.on(channel, listener);
    return () => this.off(channel, listener);
  }
}

export const realtimeBus = new RealtimeBus();
realtimeBus.setMaxListeners(500);
