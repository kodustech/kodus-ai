import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Where the chat SDK keeps the threads Kody is part of and the messages it
 * already saw (`@chat-adapter/state-pg`, whose schema this is). The SDK
 * checks these tables when it connects and says so if one is missing.
 */
export class CreateChatStateTables2026122400000000 implements MigrationInterface {
    name = 'CreateChatStateTables2026122400000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS chat_state_subscriptions (
                key_prefix text NOT NULL,
                thread_id text NOT NULL,
                created_at timestamptz NOT NULL DEFAULT now(),
                PRIMARY KEY (key_prefix, thread_id)
            )`);
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS chat_state_locks (
                key_prefix text NOT NULL,
                thread_id text NOT NULL,
                token text NOT NULL,
                expires_at timestamptz NOT NULL,
                updated_at timestamptz NOT NULL DEFAULT now(),
                PRIMARY KEY (key_prefix, thread_id)
            )`);
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS chat_state_cache (
                key_prefix text NOT NULL,
                cache_key text NOT NULL,
                value text NOT NULL,
                expires_at timestamptz,
                updated_at timestamptz NOT NULL DEFAULT now(),
                PRIMARY KEY (key_prefix, cache_key)
            )`);
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS chat_state_lists (
                key_prefix text NOT NULL,
                list_key text NOT NULL,
                seq bigserial NOT NULL,
                value text NOT NULL,
                expires_at timestamptz,
                PRIMARY KEY (key_prefix, list_key, seq)
            )`);
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS chat_state_queues (
                key_prefix text NOT NULL,
                thread_id text NOT NULL,
                seq bigserial NOT NULL,
                value text NOT NULL,
                expires_at timestamptz NOT NULL,
                PRIMARY KEY (key_prefix, thread_id, seq)
            )`);
        for (const table of ['locks', 'cache', 'lists', 'queues']) {
            await queryRunner.query(
                `CREATE INDEX IF NOT EXISTS chat_state_${table}_expires_idx ON chat_state_${table} (expires_at)`,
            );
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        for (const table of [
            'queues',
            'lists',
            'cache',
            'locks',
            'subscriptions',
        ]) {
            await queryRunner.query(`DROP TABLE IF EXISTS chat_state_${table}`);
        }
    }
}
