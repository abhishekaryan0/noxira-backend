-- CreateIndex
CREATE INDEX "chat_messages_conversation_id_is_internal_note_created_at_idx" ON "chat_messages"("conversation_id", "is_internal_note", "created_at");

-- CreateIndex
CREATE INDEX "subscriptions_plan_id_is_current_idx" ON "subscriptions"("plan_id", "is_current");
