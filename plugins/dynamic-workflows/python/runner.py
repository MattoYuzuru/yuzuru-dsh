#!/usr/bin/env python3
"""
Python 3 (>= 3.8) runner and IPC prelude for `@local/dsh-workflows`.

Reads a single JSON initialization payload from stdin, injects the Antigravity
Dynamic Workflows DSL (`agent`, `parallel`, `pipeline`, `phase`, `log`,
`tokens_used`, `with_budget`, `BudgetExceeded`, `trajectory`, `call_tool`,
`ToolError`, `args`, `CONVERSATION_ID`, `STEP_INDEX`, `WORKSPACES`), transforms
top-level `await` scripts via AST wrapping with exact line-number preservation,
and executes the workflow over the authenticated loopback HTTP IPC bridge.
"""

import ast
import asyncio
import contextvars
import inspect
import io
import json
import linecache
import os
import re
import sys
import tokenize
import traceback
import urllib.error
import urllib.request
import uuid
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence


IPC_URL = os.environ.get("DSH_WORKFLOW_IPC_URL", "").rstrip("/")
IPC_TOKEN = os.environ.get("DSH_WORKFLOW_IPC_TOKEN", "")


class BudgetExceeded(Exception):
    def __init__(self, message: str, kind: str = "budget", limit: Any = None, actual: Any = None):
        super().__init__(message)
        self.kind = kind
        self.limit = limit
        self.actual = actual


class ToolError(Exception):
    def __init__(self, message: str, code: str = "TOOL_ERROR", tool_name: str = ""):
        super().__init__(message)
        self.code = code
        self.tool_name = tool_name


def _ipc_post_sync(path: str, payload: Dict[str, Any], timeout: float = 300.0) -> Dict[str, Any]:
    if not IPC_URL or not IPC_TOKEN:
        raise RuntimeError("Dynamic Workflow IPC bridge is not configured")
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        IPC_URL + path,
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "Authorization": "Bearer " + IPC_TOKEN,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {"ok": True}
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(body)
            err = parsed.get("error", {})
            raise RuntimeError(err.get("message") or f"IPC HTTP {exc.code}: {body}")
        except json.JSONDecodeError:
            raise RuntimeError(f"IPC HTTP {exc.code}: {body}")


async def _ipc_post(path: str, payload: Dict[str, Any], timeout: float = 1800.0) -> Dict[str, Any]:
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(None, _ipc_post_sync, path, payload, timeout)


class _BudgetScope:
    def __init__(
        self,
        parent: Optional["_BudgetScope"] = None,
        max_tokens: Optional[int] = None,
        max_agents: Optional[int] = None,
        max_seconds: Optional[float] = None,
    ):
        self.scope_id = f"scope-{uuid.uuid4().hex[:12]}"
        self.parent = parent
        self.max_tokens = max_tokens
        self.max_agents = max_agents
        self.max_seconds = max_seconds
        self.tokens_spent = 0
        self.agents_spawned = 0
        self.agent_ids: List[str] = []

    def ancestors_and_self(self) -> List["_BudgetScope"]:
        chain: List[_BudgetScope] = []
        cur: Optional[_BudgetScope] = self
        while cur is not None:
            chain.append(cur)
            cur = cur.parent
        return chain

    def register_agent_spawn(self, agent_id: str) -> None:
        for s in self.ancestors_and_self():
            if s.max_agents is not None and (s.agents_spawned + 1) > s.max_agents:
                raise BudgetExceeded(
                    f"Agent budget exceeded: limit={s.max_agents}, attempted={s.agents_spawned + 1}",
                    kind="agents",
                    limit=s.max_agents,
                    actual=s.agents_spawned + 1,
                )
        for s in self.ancestors_and_self():
            s.agents_spawned += 1
            s.agent_ids.append(agent_id)

    def check_token_budget_before(self) -> None:
        for s in self.ancestors_and_self():
            if s.max_tokens is not None and s.tokens_spent >= s.max_tokens:
                raise BudgetExceeded(
                    f"Token budget exceeded: limit={s.max_tokens}, used={s.tokens_spent}",
                    kind="tokens",
                    limit=s.max_tokens,
                    actual=s.tokens_spent,
                )

    def add_tokens(self, delta: int) -> None:
        if delta <= 0:
            return
        for s in self.ancestors_and_self():
            s.tokens_spent += delta
        for s in self.ancestors_and_self():
            if s.max_tokens is not None and s.tokens_spent > s.max_tokens:
                raise BudgetExceeded(
                    f"Token budget exceeded: limit={s.max_tokens}, used={s.tokens_spent}",
                    kind="tokens",
                    limit=s.max_tokens,
                    actual=s.tokens_spent,
                )


_ROOT_SCOPE = _BudgetScope()
_CURRENT_SCOPE: contextvars.ContextVar[_BudgetScope] = contextvars.ContextVar("dsh_wf_scope", default=_ROOT_SCOPE)
_PARALLEL_SCOPE_STACK: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar("dsh_wf_parallel_scope", default=None)
_AGENT_TOKENS_CACHE: Dict[str, int] = {}
_LOOP_REF: Optional[asyncio.AbstractEventLoop] = None


def _schedule_dispose(agent_id: str) -> None:
    if not agent_id:
        return
    try:
        loop = asyncio.get_running_loop()
        loop.create_task(_ipc_post("/agent/dispose", {"agentId": agent_id}, timeout=10.0))
    except RuntimeError:
        if _LOOP_REF is not None and _LOOP_REF.is_running():
            try:
                _LOOP_REF.call_soon_threadsafe(
                    lambda aid=agent_id: _LOOP_REF.create_task(
                        _ipc_post("/agent/dispose", {"agentId": aid}, timeout=10.0)
                    )
                )
            except Exception:
                pass


class AgentHandle:
    def __init__(
        self,
        schema: Optional[Dict[str, Any]] = None,
        role: Optional[str] = None,
        type_name: str = "self",
        workspace: str = "inherit",
        model: Optional[Any] = None,
    ):
        self._agent_id = f"wf-ag-{uuid.uuid4().hex[:12]}"
        self._conversation_id: Optional[str] = None
        self._created = False
        self._disposed = False
        self._schema = schema
        self._role = role
        self._type_name = type_name
        self._workspace = workspace
        self._model = model
        self._last_total_tokens = 0
        self._counted_spawn = False

    @property
    def conversation_id(self) -> Optional[str]:
        return self._conversation_id

    async def __call__(self, prompt: str, schema: Optional[Dict[str, Any]] = None) -> Any:
        if self._disposed:
            raise RuntimeError(f"AgentHandle {self._agent_id} is already disposed")

        scope = _CURRENT_SCOPE.get()
        scope.check_token_budget_before()
        if not self._counted_spawn:
            scope.register_agent_spawn(self._agent_id)
            self._counted_spawn = True

        p_scope = _PARALLEL_SCOPE_STACK.get()
        effective_schema = schema if schema is not None else self._schema

        if not self._created:
            create_resp = await _ipc_post(
                "/agent/create",
                {
                    "agentId": self._agent_id,
                    "role": self._role,
                    "type_name": self._type_name,
                    "workspace": self._workspace,
                    "model": self._model,
                    "schema": effective_schema,
                    "scopeId": p_scope or scope.scope_id,
                },
            )
            if not create_resp.get("ok"):
                raise RuntimeError(create_resp.get("error", {}).get("message", "Failed to create agent"))
            self._created = True
            self._conversation_id = create_resp.get("agent", {}).get("conversationId")

        turn_resp = await _ipc_post(
            "/agent/turn",
            {
                "agentId": self._agent_id,
                "prompt": prompt,
                "schema": effective_schema,
                "role": self._role,
                "type_name": self._type_name,
                "workspace": self._workspace,
                "model": self._model,
                "scopeId": p_scope or scope.scope_id,
            },
        )
        if not turn_resp.get("ok"):
            raise RuntimeError(turn_resp.get("error", {}).get("message", "Agent turn failed"))

        if turn_resp.get("conversationId"):
            self._conversation_id = turn_resp["conversationId"]

        usage = turn_resp.get("usage") or {}
        new_total = int(usage.get("totalTokens", 0) or 0)
        delta = max(0, new_total - self._last_total_tokens)
        self._last_total_tokens = new_total
        _AGENT_TOKENS_CACHE[self._agent_id] = new_total
        if self._conversation_id:
            _AGENT_TOKENS_CACHE[self._conversation_id] = new_total

        scope.add_tokens(delta)
        return turn_resp.get("result")

    async def close(self) -> None:
        if self._disposed:
            return
        self._disposed = True
        if self._created:
            await _ipc_post("/agent/dispose", {"agentId": self._agent_id}, timeout=15.0)

    def __del__(self) -> None:
        if not self._disposed and self._created:
            self._disposed = True
            _schedule_dispose(self._agent_id)


def agent(
    prompt: Optional[str] = None,
    schema: Optional[Dict[str, Any]] = None,
    role: Optional[str] = None,
    type_name: str = "self",
    workspace: str = "inherit",
    model: Optional[Any] = None,
) -> Any:
    handle = AgentHandle(
        schema=schema,
        role=role,
        type_name=type_name,
        workspace=workspace,
        model=model,
    )
    if prompt is None:
        return handle

    async def _single_shot() -> Any:
        try:
            return await handle(prompt, schema=schema)
        finally:
            await handle.close()

    return _single_shot()


def log(*values: Any) -> None:
    text = " ".join(str(v) for v in values)
    try:
        _ipc_post_sync("/log", {"text": text, "level": "info"}, timeout=10.0)
    except Exception:
        pass


def phase(name: str) -> None:
    _ipc_post_sync("/phase", {"name": str(name)}, timeout=10.0)


async def _to_awaitable(val: Any) -> Any:
    if inspect.isawaitable(val):
        return await val
    return val


async def parallel(items: Iterable[Any], fn: Callable[[Any], Any]) -> List[Any]:
    item_list = list(items)
    if not item_list:
        return []

    p_scope = f"par-{uuid.uuid4().hex[:10]}"
    token = _PARALLEL_SCOPE_STACK.set(p_scope)
    try:
        tasks = [asyncio.create_task(_to_awaitable(fn(item))) for item in item_list]
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_EXCEPTION)
        first_exc: Optional[BaseException] = None
        for t in done:
            if not t.cancelled():
                exc = t.exception()
                if exc is not None:
                    first_exc = exc
                    break

        if first_exc is not None:
            for p in pending:
                p.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
            try:
                await _ipc_post("/cancel", {"scopeId": p_scope, "reason": str(first_exc)}, timeout=10.0)
            except Exception:
                pass
            raise first_exc

        if pending:
            await asyncio.gather(*pending)

        return [t.result() for t in tasks]
    finally:
        _PARALLEL_SCOPE_STACK.reset(token)


async def pipeline(items: Iterable[Any], fn: Callable[[Any], Any]) -> List[Any]:
    results: List[Any] = []
    for item in items:
        results.append(await _to_awaitable(fn(item)))
    return results


def tokens_used(agent_or_scope: Any = None) -> int:
    if agent_or_scope is None:
        return _CURRENT_SCOPE.get().tokens_spent
    if isinstance(agent_or_scope, _BudgetScope):
        return agent_or_scope.tokens_spent
    if isinstance(agent_or_scope, AgentHandle):
        aid = agent_or_scope._agent_id
        if aid in _AGENT_TOKENS_CACHE:
            return _AGENT_TOKENS_CACHE[aid]
        resp = _ipc_post_sync("/tokens", {"agentId": aid}, timeout=10.0)
        total = int((resp.get("usage") or {}).get("totalTokens", 0) or 0)
        _AGENT_TOKENS_CACHE[aid] = total
        return total
    if isinstance(agent_or_scope, str):
        if agent_or_scope in _AGENT_TOKENS_CACHE:
            return _AGENT_TOKENS_CACHE[agent_or_scope]
        resp = _ipc_post_sync("/tokens", {"agentId": agent_or_scope}, timeout=10.0)
        return int((resp.get("usage") or {}).get("totalTokens", 0) or 0)
    return _CURRENT_SCOPE.get().tokens_spent


async def with_budget(
    awaitable_or_fn: Any,
    max_tokens: Optional[int] = None,
    max_agents: Optional[int] = None,
    max_seconds: Optional[float] = None,
    *,
    timeout: Optional[float] = None,
) -> Any:
    effective_seconds = max_seconds if max_seconds is not None else timeout
    parent_scope = _CURRENT_SCOPE.get()
    scope = _BudgetScope(
        parent=parent_scope,
        max_tokens=max_tokens,
        max_agents=max_agents,
        max_seconds=effective_seconds,
    )
    tok = _CURRENT_SCOPE.set(scope)
    try:
        target = awaitable_or_fn() if callable(awaitable_or_fn) else awaitable_or_fn
        coro = _to_awaitable(target)
        if effective_seconds is not None:
            try:
                return await asyncio.wait_for(coro, timeout=float(effective_seconds))
            except asyncio.TimeoutError:
                try:
                    await _ipc_post(
                        "/cancel",
                        {"agentIds": scope.agent_ids, "scopeId": scope.scope_id, "reason": "with_budget timeout"},
                        timeout=10.0,
                    )
                except Exception:
                    pass
                raise BudgetExceeded(
                    f"Time budget exceeded: limit={effective_seconds}s",
                    kind="seconds",
                    limit=effective_seconds,
                    actual=effective_seconds,
                )
        return await coro
    except BudgetExceeded:
        if scope.agent_ids:
            try:
                await _ipc_post(
                    "/cancel",
                    {"agentIds": scope.agent_ids, "scopeId": scope.scope_id, "reason": "BudgetExceeded"},
                    timeout=10.0,
                )
            except Exception:
                pass
        raise
    finally:
        _CURRENT_SCOPE.reset(tok)


def trajectory(
    last: Optional[int] = None,
    types: Optional[Sequence[str]] = None,
    tools: Optional[Sequence[str]] = None,
    min_index: Optional[int] = None,
    max_index: Optional[int] = None,
) -> List[Dict[str, Any]]:
    resp = _ipc_post_sync(
        "/trajectory",
        {
            "last": last,
            "types": list(types) if types is not None else None,
            "tools": list(tools) if tools is not None else None,
            "min_index": min_index,
            "max_index": max_index,
        },
        timeout=15.0,
    )
    return list(resp.get("events") or [])


async def call_tool(name: str, **tool_args: Any) -> Any:
    resp = await _ipc_post("/tool", {"name": name, "args": tool_args})
    if not resp.get("ok"):
        err = resp.get("error") or {}
        raise ToolError(
            err.get("message") or f"Tool {name} failed",
            code=err.get("code") or "TOOL_ERROR",
            tool_name=err.get("toolName") or name,
        )
    return resp.get("result")


def _shift_ast_locations(node: ast.AST, line_delta: int, col_delta: int) -> None:
    for child in ast.walk(node):
        if hasattr(child, "lineno") and child.lineno is not None:
            child.lineno = max(1, child.lineno - line_delta)
        if hasattr(child, "end_lineno") and child.end_lineno is not None:
            child.end_lineno = max(1, child.end_lineno - line_delta)
        if hasattr(child, "col_offset") and child.col_offset is not None and child.col_offset >= col_delta:
            child.col_offset -= col_delta
        if hasattr(child, "end_col_offset") and child.end_col_offset is not None and child.end_col_offset >= col_delta:
            child.end_col_offset -= col_delta


def _find_multiline_string_continuations(source: str) -> set:
    cont_lines = set()
    try:
        tokens = tokenize.generate_tokens(io.StringIO(source).readline)
        for tok in tokens:
            if tok.type == tokenize.STRING and tok.end[0] > tok.start[0]:
                for ln in range(tok.start[0] + 1, tok.end[0] + 1):
                    cont_lines.add(ln)
    except tokenize.TokenError:
        pass
    return cont_lines


def _find_header_end_line(source: str) -> int:
    """Return 1-based end line of leading module docstring + `from __future__ import ...` statements."""
    header_end = 0
    seen_docstring = False
    seen_future = False
    paren_depth = 0
    stmt_tokens: List[tokenize.TokenInfo] = []

    try:
        for tok in tokenize.generate_tokens(io.StringIO(source).readline):
            if tok.type in (tokenize.ENCODING, tokenize.NL, tokenize.COMMENT):
                continue
            if tok.type in (tokenize.INDENT, tokenize.DEDENT):
                continue
            if tok.type == tokenize.OP and tok.string in ("(", "[", "{"):
                paren_depth += 1
            elif tok.type == tokenize.OP and tok.string in (")", "]", "}"):
                paren_depth = max(0, paren_depth - 1)

            if tok.type in (tokenize.NEWLINE, tokenize.ENDMARKER) or (
                paren_depth == 0 and tok.type == tokenize.OP and tok.string == ";"
            ):
                if stmt_tokens:
                    is_docstring = (
                        not seen_docstring
                        and not seen_future
                        and len(stmt_tokens) == 1
                        and stmt_tokens[0].type == tokenize.STRING
                    )
                    is_future = (
                        len(stmt_tokens) >= 4
                        and stmt_tokens[0].type == tokenize.NAME
                        and stmt_tokens[0].string == "from"
                        and stmt_tokens[1].type == tokenize.NAME
                        and stmt_tokens[1].string == "__future__"
                        and stmt_tokens[2].type == tokenize.NAME
                        and stmt_tokens[2].string == "import"
                    )
                    if is_docstring:
                        seen_docstring = True
                        header_end = stmt_tokens[-1].end[0]
                    elif is_future:
                        seen_future = True
                        header_end = stmt_tokens[-1].end[0]
                    else:
                        break
                    stmt_tokens = []
                if tok.type == tokenize.ENDMARKER:
                    break
            else:
                stmt_tokens.append(tok)
    except tokenize.TokenError:
        return 0

    return header_end


def compile_workflow_script(source: str, filename: str) -> Any:
    lines = source.splitlines()
    # Populate linecache with exact original lines so tracebacks render user lines verbatim.
    linecache.cache[filename] = (
        len(source),
        None,
        [ln + "\n" for ln in lines] if lines else ["\n"],
        filename,
    )

    cont_lines = _find_multiline_string_continuations(source)
    header_end = _find_header_end_line(source)

    header_lines: List[str] = lines[:header_end]
    body_lines: List[str] = []
    for idx in range(header_end + 1, len(lines) + 1):
        raw_line = lines[idx - 1]
        if idx in cont_lines:
            body_lines.append(raw_line)
        elif not raw_line.strip():
            body_lines.append("")
        else:
            body_lines.append("    " + raw_line)

    if not body_lines or all(not ln.strip() for ln in body_lines):
        body_lines.append("    pass")

    def_line = len(header_lines) + 1
    wrapped_lines = [*header_lines, "async def __dsh_workflow_main__():", *body_lines]
    wrapped_source = "\n".join(wrapped_lines) + "\n"

    try:
        tree = ast.parse(wrapped_source, filename=filename, mode="exec")
    except SyntaxError as exc:
        raw_lineno = exc.lineno or 1
        if raw_lineno <= def_line:
            orig_lineno = max(1, raw_lineno)
            orig_offset = max(1, exc.offset or 1)
        else:
            orig_lineno = max(1, raw_lineno - 1)
            orig_offset = max(1, (exc.offset or 1) - 4)
        orig_line = lines[orig_lineno - 1] if 1 <= orig_lineno <= len(lines) else (exc.text or "")
        fixed_exc = SyntaxError(
            exc.msg,
            (filename, orig_lineno, orig_offset, orig_line + ("\n" if orig_line and not orig_line.endswith("\n") else "")),
        )
        raise fixed_exc from None

    # Shift only `__dsh_workflow_main__` and its body by -1 line / -4 cols; hoisted header keeps exact lines.
    if tree.body and isinstance(tree.body[-1], ast.AsyncFunctionDef):
        _shift_ast_locations(tree.body[-1], line_delta=1, col_delta=4)
    return compile(tree, filename, "exec")


async def _run_main() -> None:
    global _LOOP_REF
    _LOOP_REF = asyncio.get_running_loop()

    raw_init = sys.stdin.read()
    init = json.loads(raw_init) if raw_init.strip() else {}

    source = init.get("script", "")
    script_label = init.get("scriptLabel") or "<workflow>"
    wf_args = init.get("args") or {}
    conversation_id = init.get("conversationId")
    step_index = int(init.get("stepIndex") or 0)
    workspaces = list(init.get("workspaces") or [])

    env_globals: Dict[str, Any] = {
        "__name__": "__dsh_workflow__",
        "__file__": script_label,
        "asyncio": asyncio,
        "json": json,
        "log": log,
        "phase": phase,
        "agent": agent,
        "parallel": parallel,
        "pipeline": pipeline,
        "tokens_used": tokens_used,
        "with_budget": with_budget,
        "BudgetExceeded": BudgetExceeded,
        "trajectory": trajectory,
        "call_tool": call_tool,
        "ToolError": ToolError,
        "args": wf_args,
        "CONVERSATION_ID": conversation_id,
        "STEP_INDEX": step_index,
        "WORKSPACES": workspaces,
    }

    try:
        code_obj = compile_workflow_script(source, script_label)
        exec(code_obj, env_globals, env_globals)
        main_coro = env_globals["__dsh_workflow_main__"]()
        ret_val = await main_coro
        try:
            json.dumps(ret_val)
            safe_ret = ret_val
        except TypeError:
            safe_ret = str(ret_val) if ret_val is not None else None

        await _ipc_post("/result", {"ok": True, "returnValue": safe_ret}, timeout=15.0)
    except SyntaxError as exc:
        tb = "".join(traceback.format_exception_only(type(exc), exc)).strip()
        try:
            await _ipc_post(
                "/result",
                {
                    "ok": False,
                    "error": {
                        "type": "SyntaxError",
                        "message": f"{exc.msg} ({script_label}, line {exc.lineno})",
                        "lineno": exc.lineno,
                        "traceback": tb,
                    },
                },
                timeout=15.0,
            )
        except Exception:
            pass
        sys.stderr.write(tb + "\n")
        sys.exit(1)
    except BaseException as exc:
        tb_entries = traceback.extract_tb(exc.__traceback__)
        user_start = 0
        for idx, frame in enumerate(tb_entries):
            if frame.filename == script_label:
                user_start = idx
                break
        filtered = tb_entries[user_start:]
        tb_lines = ["Traceback (most recent call last):"]
        tb_lines.extend(traceback.format_list(filtered))
        tb_lines.extend(traceback.format_exception_only(type(exc), exc))
        tb = "\n".join(line.rstrip("\n") for line in tb_lines).strip()
        try:
            await _ipc_post(
                "/result",
                {
                    "ok": False,
                    "error": {
                        "type": type(exc).__name__,
                        "message": str(exc) or type(exc).__name__,
                        "traceback": tb,
                    },
                },
                timeout=15.0,
            )
        except Exception:
            pass
        sys.stderr.write(tb + "\n")
        sys.exit(1)


if __name__ == "__main__":
    asyncio.run(_run_main())
