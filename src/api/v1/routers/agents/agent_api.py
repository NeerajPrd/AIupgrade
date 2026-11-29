"""Agent-as-API: publish an agent's RAG chat as a callable REST endpoint."""

import re
import asyncio
from uuid import UUID
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Header, Request, status
from fastapi.responses import JSONResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from pydantic import BaseModel, Field
from loguru import logger

from src.core.database import get_db
from src.models.sql.models import Agent
from src.models.sql.agent_api import AgentAPI
from src.schemas.common import SuccessResponse, FailureResponse
from src.services.agents.conversation_usage import (
    SOURCE_AGENT_API,
    conversation_belongs_to_agent,
    count_new_conversations,
    count_user_messages,
    is_cap_reached,
)
from src.core.settings import system_setting
from src.services.spend.tracker import send_alerts_in_background
from src.services.spend.usage import Prices, collect_usage, cost_nano_usd
from src.services.leads.detection import has_contact_info
from src.services.leads.service import process_lead_in_background

router = APIRouter()


def _get_user_id(request: Request) -> str:
    return request.state.user_id


# ============================================================
# MANAGEMENT ENDPOINTS (require user auth)
# ============================================================

@router.post("/agent/{agent_id}/publish-api", operation_id="publish_agent_api")
async def publish_agent_api(
    agent_id: str,
    request: Request,
    slug: Optional[str] = None,
    db: AsyncSession = Depends(get_db),
):
    """Publish an agent as a callable chat API endpoint. Returns the API key (shown only once)."""
    user_id = _get_user_id(request)

    agent = await db.get(Agent, UUID(agent_id))
    if not agent:
        return JSONResponse(
            status_code=status.HTTP_404_NOT_FOUND,
            content=FailureResponse(status="fail", message="Agent not found").model_dump(),
        )
    if str(agent.user_id) != str(user_id):
        return JSONResponse(
            status_code=status.HTTP_403_FORBIDDEN,
            content=FailureResponse(status="fail", message="Not your agent").model_dump(),
        )

    existing = await db.execute(select(AgentAPI).where(AgentAPI.agent_id == UUID(agent_id)))
    if existing.scalar_one_or_none():
        return JSONResponse(
            status_code=status.HTTP_409_CONFLICT,
            content=FailureResponse(
                status="fail",
                message="Agent already has an API. Revoke first to regenerate.",
            ).model_dump(),
        )

    if not slug:
        slug = re.sub(r"[^a-z0-9]+", "-", (agent.name or "agent").lower()).strip("-")
        slug = f"{slug}-{agent_id[:8]}"

    slug_exists = await db.execute(select(AgentAPI).where(AgentAPI.slug == slug))
    if slug_exists.scalar_one_or_none():
        slug = f"{slug}-{int(datetime.now().timestamp()) % 10000}"

    raw_key, key_hash, key_prefix = AgentAPI.generate_api_key()

    api_record = AgentAPI(
        agent_id=UUID(agent_id),
        user_id=UUID(str(user_id)),
        slug=slug,
        api_key_hash=key_hash,
        api_key_prefix=key_prefix,
        is_active=True,
    )
    db.add(api_record)
    await db.commit()
    await db.refresh(api_record)

    base_url = str(request.base_url).rstrip("/")

    return JSONResponse(
        status_code=status.HTTP_200_OK,
        content=SuccessResponse(
            status="success",
            message="Agent API published successfully",
            data={
                "api_id": str(api_record.id),
                "slug": slug,
                "api_key": raw_key,  # Only shown once!
                "endpoint": f"{base_url}/api/v1/agent-api/{slug}/chat",
                "rate_limit_per_minute": api_record.rate_limit_per_minute,
                "warning": "Save your API key now. It cannot be retrieved later.",
            },
        ).model_dump(),
    )


@router.get("/agent/{agent_id}/api-info", operation_id="get_agent_api_info")
async def get_agent_api_info(
    agent_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    """Get API info for an agent (without the full key)."""
    user_id = _get_user_id(request)

    result = await db.execute(
        select(AgentAPI).where(
            AgentAPI.agent_id == UUID(agent_id),
            AgentAPI.user_id == UUID(str(user_id)),
        )
    )
    api_record = result.scalar_one_or_none()
    if not api_record:
        return JSONResponse(
            status_code=status.HTTP_404_NOT_FOUND,
            content=FailureResponse(status="fail", message="No API published for this agent").model_dump(),
        )

    return JSONResponse(
        status_code=status.HTTP_200_OK,
        content=SuccessResponse(
            status="success",
            message="Agent API info",
            data={
                "api_id": str(api_record.id),
                "slug": api_record.slug,
                "api_key_prefix": api_record.api_key_prefix,
                "is_active": api_record.is_active,
                "rate_limit_per_minute": api_record.rate_limit_per_minute,
                "timeout_seconds": api_record.timeout_seconds,
                "total_calls": api_record.total_calls,
                "last_called_at": api_record.last_called_at.isoformat() if api_record.last_called_at else None,
                "created_at": api_record.created_at.isoformat(),
            },
        ).model_dump(),
    )


@router.delete("/agent/{agent_id}/api", operation_id="revoke_agent_api")
async def revoke_agent_api(
    agent_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    """Revoke API access for an agent."""
    user_id = _get_user_id(request)

    result = await db.execute(
        select(AgentAPI).where(
            AgentAPI.agent_id == UUID(agent_id),
            AgentAPI.user_id == UUID(str(user_id)),
        )
    )
    api_record = result.scalar_one_or_none()
    if not api_record:
        return JSONResponse(
            status_code=status.HTTP_404_NOT_FOUND,
            content=FailureResponse(status="fail", message="No API found for this agent").model_dump(),
        )

    await db.delete(api_record)
    await db.commit()

    return JSONResponse(
        status_code=status.HTTP_200_OK,
        content=SuccessResponse(status="success", message="Agent API revoked", data={}).model_dump(),
    )


class UpdateAgentApiRequest(BaseModel):
    is_active: Optional[bool] = None
    rate_limit: Optional[int] = None
    timeout: Optional[int] = None


@router.patch("/agent/{agent_id}/api", operation_id="update_agent_api")
async def update_agent_api(
    agent_id: str,
    body: UpdateAgentApiRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    """Update API settings (active status, rate limit, timeout)."""
    user_id = _get_user_id(request)

    result = await db.execute(
        select(AgentAPI).where(
            AgentAPI.agent_id == UUID(agent_id),
            AgentAPI.user_id == UUID(str(user_id)),
        )
    )
    api_record = result.scalar_one_or_none()
    if not api_record:
        return JSONResponse(
            status_code=status.HTTP_404_NOT_FOUND,
            content=FailureResponse(status="fail", message="No API found").model_dump(),
        )

    if body.is_active is not None:
        api_record.is_active = body.is_active
    if body.rate_limit is not None:
        api_record.rate_limit_per_minute = max(1, min(body.rate_limit, 1000))
    if body.timeout is not None:
        api_record.timeout_seconds = max(10, min(body.timeout, 600))

    await db.commit()

    return JSONResponse(
        status_code=status.HTTP_200_OK,
        content=SuccessResponse(status="success", message="API settings updated", data={}).model_dump(),
    )


# ============================================================
# PUBLIC CHAT ENDPOINT (API key auth, no user session)
# ============================================================

async def _authenticated_api_record(db: AsyncSession, slug: str, api_key: str) -> AgentAPI:
    """The active API record for `slug` if `api_key` is its key; otherwise the matching HTTP error."""
    result = await db.execute(select(AgentAPI).where(AgentAPI.slug == slug))
    api_record = result.scalar_one_or_none()
    if not api_record:
        raise HTTPException(status_code=404, detail="API endpoint not found")
    if not api_record.is_active:
        raise HTTPException(status_code=403, detail="This API endpoint is disabled")
    if AgentAPI.hash_key(api_key) != api_record.api_key_hash:
        raise HTTPException(status_code=401, detail="Invalid API key")
    return api_record


def _whatsapp_digits(agent) -> str:
    """The owner's WhatsApp number as wa.me expects it (digits only), or ''."""
    return "".join(ch for ch in (getattr(agent, "lead_whatsapp_number", None) or "") if ch.isdigit())


RATE_LIMITED_MESSAGE = "You're sending messages a bit too fast. Please wait a moment and try again."
DAILY_LIMIT_MESSAGE = "You've reached today's message limit for this chat. Please contact us directly or try again tomorrow."


def _too_many_requests(code: str, message: str, retry_after_s: int) -> HTTPException:
    """Every agent-api 429 has the same shape, {"detail": {"code", "message"}} plus Retry-After, so the
    widget can show `message` as is. CORS headers are added by PublicAgentApiCORSMiddleware."""
    return HTTPException(status_code=429, detail={"code": code, "message": message},
                         headers={"Retry-After": str(retry_after_s)})


# Widget settings are read once per page view, so allow more of these than chat messages.
CONFIG_RATE_LIMIT_PER_MINUTE = 240


@router.post("/agent-api/{slug}/config", operation_id="agent_widget_config")
async def widget_config(
    slug: str,
    request: Request,
    x_api_key: str = Header(..., alias="X-API-Key"),
    db: AsyncSession = Depends(get_db),
):
    """
    Settings the chat widget needs before the first message: whether to show the
    "Powered by Spirit Monkey" line and the owner's WhatsApp number. Read-only and cheap
    (no LLM call, not counted as a chat). POST only because that is what the public
    agent-api CORS policy allows.
    """
    api_record = await _authenticated_api_record(db, slug, x_api_key)
    allowed = await request.app.state.limiter.allow(
        key=f"agent_api_config:{api_record.id}", limit=CONFIG_RATE_LIMIT_PER_MINUTE, window_s=60
    )
    if not allowed:
        raise _too_many_requests("rate_limited", RATE_LIMITED_MESSAGE, retry_after_s=60)
    agent = await db.get(Agent, api_record.agent_id)
    if not agent:
        raise HTTPException(status_code=404, detail="Agent not found")
    return {
        "hide_branding": bool(getattr(agent, "hide_branding", False)),
        "whatsapp": _whatsapp_digits(agent) or None,
    }


class AgentApiChatRequest(BaseModel):
    message: str
    conversation_id: Optional[str] = None
    file_data: Optional[str] = None
    file_name: Optional[str] = None
    # Random id the widget keeps per browser; with the IP address it identifies a visitor for spam limits.
    session_id: Optional[str] = Field(default=None, max_length=64)


BUDGET_EXHAUSTED_MESSAGE = "Our assistant is unavailable right now. Please contact us directly."
CONVERSATION_LIMIT_MESSAGE = (
    "Thanks for chatting with us! This conversation has reached its message limit. "
    "Please leave your phone number or email and our team will contact you, or start a new chat later."
)
CONVERSATION_LIMIT_THANKS = "Thank you! Our team will contact you soon."


def _visitor_ip(request: Request) -> str:
    """The visitor's IP. Behind Caddy every request comes from the proxy, so use the address the
    proxy itself appended: the right-most X-Forwarded-For entry (left ones can be forged by clients)."""
    forwarded = request.headers.get("x-forwarded-for", "")
    if forwarded.strip():
        return forwarded.split(",")[-1].strip()[:64]
    return (request.client.host if request.client else "unknown")[:64]


def _visitor_key(request: Request, agent_id, session_id: Optional[str]) -> str:
    session = re.sub(r"[^A-Za-z0-9_-]", "", session_id or "")[:64] or "-"
    return f"{agent_id}:{_visitor_ip(request)}:{session}"


def _unavailable_message(agent) -> str:
    """The budget-exhausted message, followed by the client's contact details when set."""
    contact = (getattr(agent, "contact_details", None) or "").strip()
    if not contact:
        whatsapp = getattr(agent, "lead_whatsapp_number", None)
        contact = f"WhatsApp: {whatsapp}" if whatsapp else ""
    return f"{BUDGET_EXHAUSTED_MESSAGE}\n\n{contact}" if contact else BUDGET_EXHAUSTED_MESSAGE


async def _enforce_visitor_limits(request: Request, agent_id, session_id: Optional[str]) -> None:
    """Per visitor (IP + widget session) and agent: N messages a minute and M a day, else 429."""
    limiter = request.app.state.limiter
    key = _visitor_key(request, agent_id, session_id)
    if not await limiter.allow(key=f"visitor_min:{key}", limit=system_setting.VISITOR_MESSAGES_PER_MINUTE, window_s=60):
        raise _too_many_requests("visitor_rate_limited", RATE_LIMITED_MESSAGE, retry_after_s=60)
    if not await limiter.allow(key=f"visitor_day:{key}", limit=system_setting.VISITOR_MESSAGES_PER_DAY, window_s=86400):
        raise _too_many_requests("visitor_daily_limit", DAILY_LIMIT_MESSAGE, retry_after_s=3600)


@router.post("/agent-api/{slug}/chat", operation_id="agent_chat_via_api")
async def chat_via_agent_api(
    slug: str,
    body: AgentApiChatRequest,
    request: Request,
    background_tasks: BackgroundTasks,
    x_api_key: str = Header(..., alias="X-API-Key"),
    db: AsyncSession = Depends(get_db),
):
    """
    Chat with a published agent (grounded in its ingested documents via RAG).

    Auth: X-API-Key header
    Input: JSON body with 'message' (and optional 'conversation_id' to continue a thread)
    Output: Final agent response

    Limits (all set in .env, see src/core/settings.py): message length, messages per visitor per
    minute and per day, messages per conversation, reply length, history sent to the model, and
    the agent's monthly budget. Leads are captured whatever the outcome.

    Example:
        curl -X POST https://your-domain/api/v1/agent-api/my-agent/chat \\
          -H "X-API-Key: agapi_xxxxx" \\
          -H "Content-Type: application/json" \\
          -d '{"message": "What does the document say about pricing?"}'
    """
    # 1-2. Find the API record by slug and validate the API key
    api_record = await _authenticated_api_record(db, slug, x_api_key)

    # 2a. Reject over-long messages before doing anything else.
    max_chars = system_setting.MAX_USER_MESSAGE_CHARS
    if len(body.message or "") > max_chars:
        raise HTTPException(
            status_code=413,
            detail={"code": "message_too_long",
                    "message": f"Your message is too long. Please keep it under {max_chars:,} characters."},
        )

    # 2b. Spam limits per visitor, then this endpoint's own per-minute limit.
    await _enforce_visitor_limits(request, api_record.agent_id, body.session_id)
    allowed = await request.app.state.limiter.allow(
        key=f"agent_api:{api_record.id}",
        limit=api_record.rate_limit_per_minute,
        window_s=60,
    )
    if not allowed:
        raise _too_many_requests("rate_limited", RATE_LIMITED_MESSAGE, retry_after_s=60)

    # 3. Load agent
    agent = await db.get(Agent, api_record.agent_id)
    if not agent:
        raise HTTPException(status_code=404, detail="Agent not found")

    # 4. Continue an existing thread of this agent, or start a new one (owned by the
    #    agent's owner). Only new threads are subject to the agent's chat cap, so
    #    conversations already in progress can always finish.
    chat_service = request.app.state.agent_chat_service
    conversation_id = body.conversation_id
    previous_user_messages = 0
    if conversation_id:
        if not await conversation_belongs_to_agent(db, conversation_id, agent.id):
            raise HTTPException(
                status_code=404,
                detail={
                    "code": "conversation_not_found",
                    "message": "Conversation not found. Start a new conversation without conversation_id.",
                },
            )
        previous_user_messages = await count_user_messages(db, conversation_id)
    else:
        if agent.chat_cap is not None:
            used = await count_new_conversations(db, agent.id, agent.chat_cap_starts_at)
            if is_cap_reached(agent.chat_cap, used):
                raise HTTPException(
                    status_code=402,
                    detail={
                        "code": "chat_cap_reached",
                        "message": "This assistant has reached its conversation limit. Existing conversations can continue.",
                    },
                )
        conversation_id = await chat_service.create_conversation(
            user_id=str(agent.user_id),
            agent_id=str(agent.id),
            source=SOURCE_AGENT_API,
        )

    start_time = datetime.now(timezone.utc)
    tracker = getattr(request.app.state, "spend_tracker", None)
    notice = None

    # 5a. No AI call when the conversation is too long or the monthly budget is used up: the visitor
    #     gets a fixed reply instead, and both messages are stored so lead capture works as usual.
    if previous_user_messages >= system_setting.MAX_MESSAGES_PER_CONVERSATION:
        notice = "conversation_limit"
        full_response = CONVERSATION_LIMIT_THANKS if has_contact_info(body.message) else CONVERSATION_LIMIT_MESSAGE
    elif tracker is not None and await tracker.is_over_budget(agent):
        notice = "budget_exhausted"
        full_response = _unavailable_message(agent)
        # e.g. the budget was lowered below this month's spend: make sure the 100% alert goes out
        background_tasks.add_task(send_alerts_in_background, tracker, agent, await tracker.spent_nano(agent.id))

    if notice:
        await chat_service.add_message(conversation_id, "user", body.message)
        await chat_service.add_message(conversation_id, "assistant", full_response)
    else:
        # 5b. Run the chat synchronously (within timeout), accumulating streamed tokens, and
        #     record what the Gemini calls cost.
        orchestrator = request.app.state.chat_orchestrator

        async def _collect() -> str:
            full_response = ""
            async for token in orchestrator.stream_chat(
                user_id=str(agent.user_id),
                agent_id=str(agent.id),
                history_id=conversation_id,
                message=body.message,
                http_client=getattr(request.app.state, "httpx_client", None),
                crawl_service=getattr(request.app.state, "crawl_service", None),
                file_data=body.file_data,
                file_name=body.file_name,
                knowledge_base_only=True,
                max_history_messages=system_setting.MAX_HISTORY_MESSAGES,
                max_output_tokens=system_setting.MAX_OUTPUT_TOKENS,
                thinking_budget=system_setting.THINKING_BUDGET_TOKENS,
            ):
                full_response += token
            return full_response

        with collect_usage() as usage:
            try:
                full_response = await asyncio.wait_for(_collect(), timeout=api_record.timeout_seconds)
            except asyncio.TimeoutError:
                raise HTTPException(status_code=504, detail="Agent chat timed out")
            except Exception as e:
                logger.error(f"Agent API chat failed: {e}")
                raise HTTPException(status_code=500, detail=f"Chat failed: {str(e)}")
            finally:
                if tracker is not None and usage.calls:
                    await _record_spend(tracker, agent, usage, background_tasks)

    # 6. Update API usage stats
    api_record.total_calls += 1
    api_record.last_called_at = datetime.now(timezone.utc)
    await db.commit()

    duration_ms = int((datetime.now(timezone.utc) - start_time).total_seconds() * 1000)

    # 7. Lead capture. The regex gate costs microseconds; only messages with a phone number or
    #    email schedule work, which runs after the response has been sent (see src/services/leads).
    postgres_manager = getattr(request.app.state, "postgres_manager", None)
    if postgres_manager is not None and has_contact_info(body.message):
        background_tasks.add_task(
            process_lead_in_background, postgres_manager, str(agent.id), conversation_id, body.message
        )

    result = {
        "success": True,
        "conversation_id": conversation_id,
        "response": full_response,
        "usage": {"duration_ms": duration_ms},
    }
    if notice:
        result["notice"] = notice
    # The widget shows a "Chat on WhatsApp" button when the owner has a number set (digits only, as wa.me expects).
    whatsapp = _whatsapp_digits(agent)
    if whatsapp:
        result["handoff"] = {"whatsapp": whatsapp}
    return result


async def _record_spend(tracker, agent, usage, background_tasks: BackgroundTasks) -> None:
    """Add this request's Gemini cost to the agent's month; alerts are emailed after the response."""
    try:
        cost = cost_nano_usd(usage, Prices.from_settings())
        total = await tracker.record(agent, usage, cost)
        background_tasks.add_task(send_alerts_in_background, tracker, agent, total)
    except Exception as err:  # never fail the visitor's reply because of bookkeeping
        logger.error("Could not record spend for agent {}: {}", agent.id, type(err).__name__)
