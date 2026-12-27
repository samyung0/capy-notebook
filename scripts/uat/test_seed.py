#!/usr/bin/env python3
"""Small offline checks for UAT targeting, identity reuse and SSH quoting."""

import importlib.util
import shlex
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

spec = importlib.util.spec_from_file_location(
    "uat_seed", Path(__file__).with_name("seed.py")
)
seed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(seed)


class SeedTest(unittest.TestCase):
    def user(self):
        return {
            "id": "user_fixture1",
            "banned": False,
            "locked": False,
            "primary_email_address_id": "email_1",
            "email_addresses": [
                {
                    "id": "email_1",
                    "email_address": "capy-uat-owner@stablestudio.org",
                    "verification": {"status": "verified"},
                }
            ],
        }

    def test_target_is_explicitly_uat(self):
        values = {
            "DEPLOYMENT_APP_URL": seed.APP_URL,
            "CLERK_SECRET_KEY": "sk_test_synthetic",
            "STRIPE_SECRET_KEY": "sk_test_synthetic",
            "UAT_STRIPE_ACCOUNT_ID": "acct_synthetic",
            "STRIPE_PRICE_PRO": "price_synthetic",
        }
        seed.validate_config(values)
        self.assertEqual(seed.APP_URL, "https://uat.capynotebook.com")
        for changed in (
            {"DEPLOYMENT_APP_URL": "https://uat-app.capynotebook.com"},
            {"DEPLOYMENT_APP_URL": "https://app.uat.capynotebook.com"},
            {"DEPLOYMENT_APP_URL": "https://app.capynotebook.com"},
            {"DEPLOYMENT_APP_URL": "https://capynotebook.com"},
            {"DEPLOYMENT_API_URL": "https://api.capynotebook.com"},
            {"STRIPE_SECRET_KEY": "sk_live_synthetic"},
        ):
            with self.assertRaises(seed.SeedError):
                seed.validate_config({**values, **changed})

    def test_clerk_key_must_match_primary_uat_domain(self):
        primary = {
            "name": "uat.capynotebook.com",
            "is_satellite": False,
            "frontend_api_url": "https://clerk.uat.capynotebook.com",
        }
        client = Mock()
        client.request.return_value = {"data": [primary]}
        seed.verify_instance(client)
        client.request.assert_called_once_with("GET", "/domains")
        for domains in (
            [],
            [{**primary, "is_satellite": True}],
            [{**primary, "name": "app.uat.capynotebook.com"}],
            [{**primary, "name": "capynotebook.com"}],
            [{**primary, "frontend_api_url": "https://clerk.capynotebook.com"}],
            [primary, {**primary, "name": "other.example.com"}],
        ):
            client.request.return_value = {"data": domains}
            with self.assertRaises(seed.SeedError):
                seed.verify_instance(client)

    def test_existing_actor_is_read_back_without_mutation(self):
        client = Mock()
        client.request.side_effect = [[self.user()], self.user()]
        actor = seed.ensure_actor(client, "owner")
        self.assertEqual(actor["id"], "user_fixture1")
        self.assertFalse(actor["created"])
        self.assertTrue(
            all(call.args[0] == "GET" for call in client.request.call_args_list)
        )

    def test_creation_uses_verified_email_without_password_or_invitation(self):
        client = Mock()
        client.request.side_effect = [[], self.user(), self.user()]
        seed.ensure_actor(client, "owner")
        self.assertEqual(
            client.request.call_args_list[1].args,
            (
                "POST",
                "/users",
                {
                    "email_address": ["capy-uat-owner@stablestudio.org"],
                    "first_name": "Capy UAT Owner",
                    "skip_password_requirement": True,
                },
            ),
        )

    def test_unavailable_or_unverified_identity_is_preserved(self):
        for field in ("banned", "locked"):
            user = self.user()
            user[field] = True
            client = Mock()
            client.request.return_value = [user]
            with self.assertRaises(seed.SeedError):
                seed.ensure_actor(client, "owner")
            self.assertEqual(client.request.call_count, 1)
        user = self.user()
        user["email_addresses"][0]["verification"]["status"] = "unverified"
        with self.assertRaises(seed.SeedError):
            seed.verify_user(user, user["email_addresses"][0]["email_address"])

    def pro(self):
        return {
            "role": "pro",
            "id": "user_pro1",
            "email": "capy-uat-pro@stablestudio.org",
            "name": "Capy UAT Pro",
        }

    def test_pro_reuses_its_live_subscription(self):
        client = Mock()
        client.request.side_effect = [
            {"id": "acct_uat"},
            {"data": [{"id": "cus_1", "metadata": {"user_id": "user_pro1"}}]},
            {
                "data": [
                    {
                        "id": "sub_1",
                        "status": "active",
                        "items": {"data": [{"price": {"id": "price_pro"}}]},
                    }
                ]
            },
        ]
        self.assertEqual(
            seed.ensure_pro(client, self.pro(), "acct_uat", "price_pro"), "sub_1"
        )
        self.assertEqual(client.request.call_count, 3)
        self.assertEqual(
            client.request.call_args_list[1].args[1],
            "/v1/customers/search?query=metadata%5B%27user_id%27%5D%3A%27user_pro1%27&limit=2",
        )

    def test_pro_subscribes_a_new_customer_on_the_test_card(self):
        client = Mock()
        client.request.side_effect = [
            {"id": "acct_uat"},
            {"data": []},
            {"id": "cus_1"},
            {"data": []},
            {"id": "pm_1"},
            {"id": "cus_1"},
            {"id": "sub_1", "status": "active", "livemode": False},
        ]
        self.assertEqual(
            seed.ensure_pro(client, self.pro(), "acct_uat", "price_pro"), "sub_1"
        )
        calls = [call.args for call in client.request.call_args_list]
        self.assertEqual(calls[2][2]["metadata[user_id]"], "user_pro1")
        self.assertEqual(calls[4][1], "/v1/payment_methods/pm_card_visa/attach")
        self.assertEqual(
            calls[6][2],
            {
                "customer": "cus_1",
                "items[0][price]": "price_pro",
                "metadata[user_id]": "user_pro1",
                "payment_behavior": "error_if_incomplete",
            },
        )

    def test_remote_json_is_one_quoted_argument(self):
        with tempfile.NamedTemporaryFile() as key:
            payload = {"actors": [{"name": "a' $(touch NEVER) `false`"}]}
            command = seed.remote_command(key.name, "postgres-uat", payload)
            remote = shlex.split(command[-1])
            self.assertIn("root@159.195.250.206", command)
            self.assertIn("StrictHostKeyChecking=yes", command)
            self.assertEqual(remote[-2], "-v")
            self.assertTrue(remote[-1].startswith("seed={"))
            self.assertIn("$(touch NEVER)", remote[-1])
            with self.assertRaises(seed.SeedError):
                seed.remote_command(key.name, "postgres; false", payload)


if __name__ == "__main__":
    unittest.main()
