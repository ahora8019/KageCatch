import unittest

from kagecatch.session_runtime import SessionRuntime


class FakeClient:
    def __init__(self, authorized=True, telegram_user_id=12345):
        self.authorized = authorized
        self.telegram_user_id = telegram_user_id
        self.connected = False
        self.disconnected = False

    async def connect(self):
        self.connected = True

    async def is_user_authorized(self):
        return self.authorized

    async def get_me(self):
        return type("TelegramUser", (), {"id": self.telegram_user_id})()

    async def disconnect(self):
        self.disconnected = True


class FakeSessionManager:
    def __init__(self, sessions):
        self.sessions = sessions
        self.revoked = []

    async def load_session(self, user_id):
        return self.sessions.get(user_id)

    async def revoke_session(self, user_id):
        self.revoked.append(user_id)
        self.sessions.pop(user_id, None)


class SessionRuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def test_connects_only_with_saved_authorized_session(self):
        manager = FakeSessionManager({"12345": "encrypted-session-a"})
        clients = []

        def factory(session):
            client = FakeClient()
            clients.append((session, client))
            return client

        runtime = SessionRuntime(session_manager=manager, client_factory=factory)
        client = await runtime.connect_user("12345")

        self.assertTrue(client.connected)
        self.assertIs(await runtime.get_client("12345"), client)
        self.assertEqual(clients[0][0], "encrypted-session-a")

    async def test_registers_telegram_handlers_after_authorized_connection(self):
        registered = []

        async def register(client, user_id):
            registered.append((client, user_id))

        runtime = SessionRuntime(
            session_manager=FakeSessionManager({"12345": "session-a"}),
            client_factory=lambda session: FakeClient(),
            handler_registrar=register,
        )
        client = await runtime.connect_user("12345")

        self.assertEqual(registered, [(client, "12345")])

    async def test_does_not_connect_user_without_saved_session(self):
        runtime = SessionRuntime(
            session_manager=FakeSessionManager({}),
            client_factory=lambda session: FakeClient(),
        )
        with self.assertRaises(LookupError):
            await runtime.connect_user("unknown-user")

    async def test_unauthorized_session_is_disconnected_and_not_cached(self):
        manager = FakeSessionManager({"12345": "revoked-session"})
        clients = []

        def factory(session):
            client = FakeClient(authorized=False)
            clients.append(client)
            return client

        runtime = SessionRuntime(session_manager=manager, client_factory=factory)
        with self.assertRaises(PermissionError):
            await runtime.connect_user("12345")

        self.assertTrue(clients[0].disconnected)
        self.assertIsNone(await runtime.get_client("12345"))

    async def test_rejects_saved_session_owned_by_another_telegram_account(self):
        manager = FakeSessionManager({"12345": "misbound-session"})
        clients = []

        def factory(session):
            client = FakeClient(telegram_user_id=99999)
            clients.append(client)
            return client

        runtime = SessionRuntime(
            session_manager=manager,
            client_factory=factory,
        )

        with self.assertRaisesRegex(PermissionError, "does not match"):
            await runtime.connect_user("12345")

        self.assertTrue(clients[0].disconnected)
        self.assertIsNone(await runtime.get_client("12345"))

    async def test_users_receive_isolated_clients(self):
        manager = FakeSessionManager({"12345": "session-a", "67890": "session-b"})
        runtime = SessionRuntime(
            session_manager=manager,
            client_factory=lambda session: FakeClient(telegram_user_id=12345 if session == "session-a" else 67890),
        )
        client_a = await runtime.connect_user("12345")
        client_b = await runtime.connect_user("67890")
        self.assertIsNot(client_a, client_b)

    async def test_revoke_disconnects_and_removes_saved_session(self):
        manager = FakeSessionManager({"12345": "session-a"})
        runtime = SessionRuntime(
            session_manager=manager,
            client_factory=lambda session: FakeClient(),
        )
        client = await runtime.connect_user("12345")
        await runtime.revoke_user("12345")

        self.assertTrue(client.disconnected)
        self.assertEqual(manager.revoked, ["12345"])
        self.assertIsNone(await runtime.get_client("12345"))

    async def test_active_user_count_tracks_connected_clients(self):
        runtime = SessionRuntime(
            session_manager=FakeSessionManager({"12345": "session-a", "67890": "session-b"}),
            client_factory=lambda session: FakeClient(telegram_user_id=12345 if session == "session-a" else 67890),
        )
        self.assertEqual(runtime.active_user_count, 0)
        await runtime.connect_user("12345")
        await runtime.connect_user("67890")
        self.assertEqual(runtime.active_user_count, 2)
        await runtime.disconnect_user("12345")
        self.assertEqual(runtime.active_user_count, 1)

    async def test_repeated_connect_reuses_same_client(self):
        calls = []
        runtime = SessionRuntime(
            session_manager=FakeSessionManager({"12345": "session-a"}),
            client_factory=lambda session: calls.append(session) or FakeClient(),
        )
        first = await runtime.connect_user("12345")
        second = await runtime.connect_user("12345")
        self.assertIs(first, second)
        self.assertEqual(calls, ["session-a"])


    async def test_reconnect_all_restores_saved_sessions_and_reports_counts(self):
        manager = FakeSessionManager({"12345": "session-a", "67890": "session-b"})
        async def list_user_ids():
            return list(manager.sessions)
        manager.list_user_ids = list_user_ids
        runtime = SessionRuntime(
            session_manager=manager,
            client_factory=lambda session: FakeClient(authorized=session != "session-b"),
        )
        result = await runtime.reconnect_all()
        self.assertEqual(result, {"connected": 1, "failed": 1})
        self.assertEqual(runtime.active_user_count, 1)



    async def test_rejects_noncanonical_user_identifiers_before_session_load(self):
        class CountingManager(FakeSessionManager):
            def __init__(self):
                super().__init__({})
                self.load_calls = 0

            async def load_session(self, user_id):
                self.load_calls += 1
                return await super().load_session(user_id)

        manager = CountingManager()
        runtime = SessionRuntime(
            session_manager=manager,
            client_factory=lambda session: FakeClient(),
        )
        for invalid_user_id in (None, True, 123, "", " user-a", "user-a\\n", "用户-a"):
            with self.subTest(user_id=repr(invalid_user_id)):
                with self.assertRaises(ValueError):
                    await runtime.connect_user(invalid_user_id)
        self.assertEqual(manager.load_calls, 0)



    async def test_disconnect_failure_keeps_client_tracked_for_safe_retry(self):
        class FailOnceClient(FakeClient):
            def __init__(self):
                super().__init__()
                self.failures = 1

            async def disconnect(self):
                if self.failures:
                    self.failures -= 1
                    raise OSError("telegram disconnect failed")
                await super().disconnect()

        client = FailOnceClient()
        runtime = SessionRuntime(
            session_manager=FakeSessionManager({"12345": "session-a"}),
            client_factory=lambda session: client,
        )
        await runtime.connect_user("12345")

        with self.assertRaises(OSError):
            await runtime.disconnect_user("12345")

        self.assertIs(await runtime.get_client("12345"), client)
        self.assertEqual(runtime.active_user_count, 1)

        await runtime.disconnect_user("12345")

        self.assertIsNone(await runtime.get_client("12345"))
        self.assertEqual(runtime.active_user_count, 0)

    async def test_self_user_runtime_rejects_other_accounts_before_loading_sessions(self):
        class CountingManager(FakeSessionManager):
            def __init__(self):
                super().__init__({"12345": "owner-session", "67890": "other-session"})
                self.loaded = []

            async def load_session(self, user_id):
                self.loaded.append(user_id)
                return await super().load_session(user_id)

        manager = CountingManager()
        runtime = SessionRuntime(
            session_manager=manager,
            client_factory=lambda session: FakeClient(),
            allowed_user_ids={"12345"},
        )

        with self.assertRaises(PermissionError):
            await runtime.connect_user("67890")

        self.assertEqual(manager.loaded, [])
        self.assertEqual(runtime.active_user_count, 0)
        self.assertEqual(await runtime.connect_user("12345") is not None, True)

    async def test_self_user_startup_restoration_ignores_unowned_saved_sessions(self):
        manager = FakeSessionManager({
            "12345": "owner-session",
            "67890": "other-session",
        })

        async def list_user_ids():
            return list(manager.sessions)

        manager.list_user_ids = list_user_ids
        connected_sessions = []
        runtime = SessionRuntime(
            session_manager=manager,
            client_factory=lambda session: connected_sessions.append(session) or FakeClient(),
            allowed_user_ids={"12345"},
        )

        result = await runtime.restore_saved_sessions()

        self.assertEqual(result, {"connected": 1, "failed": 0})
        self.assertEqual(connected_sessions, ["owner-session"])
        self.assertEqual(runtime.active_user_count, 1)
        with self.assertRaises(PermissionError):
            await runtime.get_client("67890")

    async def test_self_user_runtime_rejects_a_legacy_session_for_the_wrong_telegram_account(self):
        client = FakeClient(telegram_user_id=67890)
        runtime = SessionRuntime(
            session_manager=FakeSessionManager({"12345": "legacy-misbound-session"}),
            client_factory=lambda session: client,
            allowed_user_ids={"12345"},
        )

        with self.assertRaisesRegex(PermissionError, "does not match"):
            await runtime.connect_user("12345")

        self.assertTrue(client.disconnected)
        self.assertEqual(runtime.active_user_count, 0)

    async def test_self_user_runtime_fails_closed_when_saved_identity_cannot_be_checked(self):
        client = FakeClient()
        client.get_me = None
        runtime = SessionRuntime(
            session_manager=FakeSessionManager({"12345": "session-without-identity-check"}),
            client_factory=lambda session: client,
            allowed_user_ids={"12345"},
        )

        with self.assertRaisesRegex(PermissionError, "cannot be verified"):
            await runtime.connect_user("12345")

        self.assertTrue(client.disconnected)
        self.assertEqual(runtime.active_user_count, 0)

    async def test_revoke_does_not_delete_session_when_disconnect_fails(self):
        class FailOnceClient(FakeClient):
            def __init__(self):
                super().__init__()
                self.failures = 1

            async def disconnect(self):
                if self.failures:
                    self.failures -= 1
                    raise OSError("telegram disconnect failed")
                await super().disconnect()

        manager = FakeSessionManager({"12345": "session-a"})
        client = FailOnceClient()
        runtime = SessionRuntime(
            session_manager=manager,
            client_factory=lambda session: client,
        )
        await runtime.connect_user("12345")

        with self.assertRaises(OSError):
            await runtime.revoke_user("12345")

        self.assertIn("12345", manager.sessions)
        self.assertEqual(manager.revoked, [])
        self.assertIs(await runtime.get_client("12345"), client)
        self.assertEqual(runtime.active_user_count, 1)

        await runtime.revoke_user("12345")

        self.assertNotIn("12345", manager.sessions)
        self.assertEqual(manager.revoked, ["12345"])
        self.assertIsNone(await runtime.get_client("12345"))
        self.assertEqual(runtime.active_user_count, 0)

if __name__ == "__main__":
    unittest.main()
