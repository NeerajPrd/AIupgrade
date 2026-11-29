"""The chat widget runs on customers' websites, so every agent-api response must carry the
public CORS headers, or the browser hides it and the widget can only say "Couldn't reach the
chat service". Built on the production app (src.launch_server.app) so the real middleware
order is what is tested, including the 429s from every limit and an unhandled error."""
import uuid
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from src.api.v1.routers.agents import agent_api as agent_api_module
from src.core.database import get_db
from src.models.sql.agent_api import AgentAPI
from src.services.limiter.memory_limiter import MemoryRateLimiter
from tests.unit.test_spend_and_limits import FakeChatService, FakeDB, FakeOrchestrator

API_KEY = "agapi_cors_test_key"
SLUG = "cors-bot"
# Not in any allowlist: a customer's site embedding the widget.
ORIGIN = "https://customer-site.example"


@pytest.fixture
def widget(monkeypatch, tmp_path):
    monkeypatch.setenv("LITE_MODE", "true")
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.setenv("WEB_CONCURRENCY", "1")
    from src.launch_server import app

    agent = SimpleNamespace(id=uuid.uuid4(), user_id=uuid.uuid4(), chat_cap=None, monthly_budget_usd=None,
                            lead_whatsapp_number=None, hide_branding=False, contact_details=None)
    api_record = SimpleNamespace(id=uuid.uuid4(), agent_id=agent.id, is_active=True,
                                 api_key_hash=AgentAPI.hash_key(API_KEY), rate_limit_per_minute=1000,
                                 timeout_seconds=30, total_calls=0, last_called_at=None)
    db = FakeDB(api_record, agent)

    async def override_db():
        yield db

    async def no_messages_yet(db_, conversation_id):
        return 0

    monkeypatch.setattr(agent_api_module, "count_user_messages", no_messages_yet)
    monkeypatch.setattr(app, "dependency_overrides", {get_db: override_db})
    for name, value in {
        "limiter": MemoryRateLimiter(),
        "agent_chat_service": FakeChatService(),
        "chat_orchestrator": FakeOrchestrator(),
        "spend_tracker": None,
        "postgres_manager": None,
    }.items():
        monkeypatch.setattr(app.state, name, value, raising=False)
    client = TestClient(app, raise_server_exceptions=False)

    def post(path="chat", body=None):
        return client.post(
            f"/api/v1/agent-api/{SLUG}/{path}",
            json=body if body is not None else {"message": "hi", "session_id": "visitor-1"},
            headers={"Origin": ORIGIN, "X-API-Key": API_KEY},
        )

    return SimpleNamespace(post=post, api_record=api_record, db=db, client=client)


def assert_readable_by_widget(response):
    """What a browser needs to hand a cross-origin response to the widget's fetch()."""
    assert response.headers.get("access-control-allow-origin") == ORIGIN
    assert "access-control-allow-credentials" not in response.headers
    exposed = [h.strip().lower() for h in response.headers.get("access-control-expose-headers", "").split(",")]
    assert "retry-after" in exposed


def assert_friendly_429(response, code, retry_after):
    assert response.status_code == 429
    assert_readable_by_widget(response)
    assert response.headers["retry-after"] == retry_after
    detail = response.json()["detail"]
    assert detail["code"] == code
    assert isinstance(detail["message"], str) and detail["message"]


def test_11th_message_in_a_minute_is_a_readable_429(widget, monkeypatch):
    monkeypatch.setattr(agent_api_module.system_setting, "VISITOR_MESSAGES_PER_MINUTE", 10)
    responses = [widget.post() for _ in range(11)]
    assert [r.status_code for r in responses] == [200] * 10 + [429]
    for r in responses[:10]:
        assert_readable_by_widget(r)
    assert_friendly_429(responses[10], "visitor_rate_limited", "60")
    assert "too fast" in responses[10].json()["detail"]["message"]


def test_daily_visitor_limit_is_a_readable_429(widget, monkeypatch):
    monkeypatch.setattr(agent_api_module.system_setting, "VISITOR_MESSAGES_PER_MINUTE", 100)
    monkeypatch.setattr(agent_api_module.system_setting, "VISITOR_MESSAGES_PER_DAY", 1)
    assert widget.post().status_code == 200
    r = widget.post()
    assert_friendly_429(r, "visitor_daily_limit", "3600")
    assert "today's message limit" in r.json()["detail"]["message"]


def test_per_assistant_limit_is_a_readable_429(widget, monkeypatch):
    monkeypatch.setattr(agent_api_module.system_setting, "VISITOR_MESSAGES_PER_MINUTE", 100)
    widget.api_record.rate_limit_per_minute = 1
    assert widget.post(body={"message": "hi", "session_id": "a"}).status_code == 200
    r = widget.post(body={"message": "hi", "session_id": "b"})  # another visitor, same assistant
    assert_friendly_429(r, "rate_limited", "60")


def test_config_limit_is_a_readable_429(widget, monkeypatch):
    monkeypatch.setattr(agent_api_module, "CONFIG_RATE_LIMIT_PER_MINUTE", 1)
    assert widget.post("config", {}).status_code == 200
    assert_friendly_429(widget.post("config", {}), "rate_limited", "60")


def test_unhandled_error_is_still_readable(widget, monkeypatch):
    # An exception the routes don't turn into an HTTP error used to be answered by Starlette's
    # outermost error handler, without CORS headers, so the widget showed "Couldn't reach...".
    async def broken_get(model, key):
        raise RuntimeError("database went away")

    monkeypatch.setattr(widget.db, "get", broken_get)
    r = widget.post()
    assert r.status_code == 500
    assert_readable_by_widget(r)
    assert r.json() == {"status": "error", "message": "Something went very wrong!"}


def test_preflight_and_other_paths_are_unchanged(widget):
    pre = widget.client.options(
        f"/api/v1/agent-api/{SLUG}/chat",
        headers={"Origin": ORIGIN, "Access-Control-Request-Method": "POST",
                 "Access-Control-Request-Headers": "content-type,x-api-key"},
    )
    assert pre.status_code == 204
    assert pre.headers["access-control-allow-origin"] == ORIGIN
    assert pre.headers["access-control-allow-headers"] == "content-type,x-api-key"
    # The cookie-authenticated app keeps its strict allowlist.
    other = widget.client.get("/api/v1/auth/options", headers={"Origin": ORIGIN})
    assert "access-control-allow-origin" not in other.headers
