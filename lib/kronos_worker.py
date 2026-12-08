import json
import math
import os
import sys
import time
import traceback

# Ensure UTF-8 on Windows piped stdio regardless of system codepage.
for _stream in (sys.stdin, sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")

# Keep protocol stdout isolated from any library print statements.
_proto_out = sys.stdout
sys.stdout = sys.stderr


def emit(obj):
    _proto_out.write(json.dumps(obj, ensure_ascii=False) + "\n")
    _proto_out.flush()


KRONOS_DIR = os.environ.get("KRONOS_DIR", r"C:\Users\Sivanujan_PC\Desktop\Kronos")
if KRONOS_DIR not in sys.path:
    sys.path.insert(0, KRONOS_DIR)

try:
    import pandas as pd
    import torch
    from model import Kronos, KronosPredictor, KronosTokenizer
except Exception as exc:
    emit({
        "type": "fatal",
        "error": f"Failed to load Kronos Python environment: {exc}",
        "fix": f"Check Kronos .venv and {KRONOS_DIR}\\model.",
    })
    sys.exit(1)

_cached = {
    "model_id": None,
    "tokenizer_id": None,
    "predictor": None,
    "device": None,
}

_lab_models = {}  # (model_id, tokenizer_id, max_context) -> {"predictor": ..., "device": ..., "load_time_ms": ...}


def ensure_predictor(model_id: str, tokenizer_id: str):
    if (
        _cached["predictor"] is not None
        and _cached["model_id"] == model_id
        and _cached["tokenizer_id"] == tokenizer_id
    ):
        return _cached["predictor"], _cached["device"]

    device = "cuda:0" if torch.cuda.is_available() else "cpu"

    emit({
        "type": "status",
        "stage": "downloading",
        "message": f"Downloading / checking model ({model_id})...",
        "device": device,
    })

    try:
        tokenizer = KronosTokenizer.from_pretrained(tokenizer_id)
        model = Kronos.from_pretrained(model_id)
    except Exception as exc:
        raise RuntimeError(
            f"Failed to download or load model ({model_id}): {exc}"
        ) from exc

    emit({
        "type": "status",
        "stage": "loading",
        "message": f"Loading model into memory ({device})...",
        "device": device,
    })

    predictor = KronosPredictor(model, tokenizer, device=device, max_context=512)
    _cached["model_id"] = model_id
    _cached["tokenizer_id"] = tokenizer_id
    _cached["predictor"] = predictor
    _cached["device"] = device
    return predictor, device


def _df_to_candles(pred_df, future_ts):
    if len(pred_df) != len(future_ts):
        raise RuntimeError(f"Expected {len(future_ts)} rows from Kronos, got {len(pred_df)}")
    out = []
    for i, (_, row) in enumerate(pred_df.iterrows()):
        o = float(row["open"])
        h = float(row["high"])
        l = float(row["low"])
        c = float(row["close"])
        v = float(row["volume"]) if "volume" in row else 0.0
        if not all(math.isfinite(x) and x > 0 for x in (o, h, l, c)):
            raise RuntimeError(f"Kronos returned invalid OHLC values (row {i})")
        if not math.isfinite(v) or v < 0:
            v = 0.0
        h = max(h, o, c)
        l = min(l, o, c)
        out.append({
            "time": int(future_ts[i]),
            "open": o,
            "high": h,
            "low": l,
            "close": c,
            "volume": v,
        })
    return out


def run_forecast(req: dict):
    model_id = req.get("model") or "NeoQuasar/Kronos-small"
    tokenizer_id = req.get("tokenizer") or "NeoQuasar/Kronos-Tokenizer-base"
    candles = req.get("candles") or []
    future_ts = req.get("futureTimestamps") or []
    mode = "multi" if req.get("mode") == "multi" else "single"
    num_paths = int(req.get("numPaths") or (20 if mode == "multi" else 1))
    if num_paths < 1:
        num_paths = 1

    if len(candles) < 10:
        raise ValueError(f"Not enough candles: {len(candles)}")
    if not future_ts:
        raise ValueError("futureTimestamps is required.")

    predictor, device = ensure_predictor(model_id, tokenizer_id)

    x_df = pd.DataFrame(candles)[["open", "high", "low", "close", "volume"]].astype(float)
    x_ts = pd.Series(pd.to_datetime([int(c["time"]) for c in candles], unit="s", utc=True))
    y_ts = pd.Series(pd.to_datetime([int(t) for t in future_ts], unit="s", utc=True))

    if mode == "single" or num_paths == 1:
        emit({
            "type": "status",
            "stage": "predicting",
            "message": "Generating forecast...",
            "device": device,
        })
        pred_df = predictor.predict(
            df=x_df,
            x_timestamp=x_ts,
            y_timestamp=y_ts,
            pred_len=len(future_ts),
            T=1.0,
            top_p=0.9,
            sample_count=1,
            verbose=False,
        )
        return {
            "predictions": _df_to_candles(pred_df, future_ts),
            "device": device,
            "model": model_id,
            "tokenizer": tokenizer_id,
        }

    # Multi-path unaveraged sampling: call sample_count=1 independently num_paths times
    paths = []
    for p_idx in range(num_paths):
        emit({
            "type": "status",
            "stage": "predicting",
            "message": f"Generating sample paths ({p_idx + 1}/{num_paths})...",
            "device": device,
        })
        pred_df = predictor.predict(
            df=x_df,
            x_timestamp=x_ts,
            y_timestamp=y_ts,
            pred_len=len(future_ts),
            T=1.0,
            top_p=0.9,
            sample_count=1,
            verbose=False,
        )
        paths.append(_df_to_candles(pred_df, future_ts))

    return {"paths": paths, "device": device, "model": model_id, "tokenizer": tokenizer_id}


def ensure_lab_predictor(model_id: str, tokenizer_id: str, max_context: int = 512):
    key = (model_id, tokenizer_id, int(max_context))
    if key in _lab_models:
        entry = _lab_models[key]
        return entry["predictor"], entry["device"], 0

    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    t0 = time.perf_counter()
    emit({
        "type": "status",
        "stage": "loading",
        "message": f"Loading {model_id} ({device})...",
        "device": device,
    })
    tokenizer = KronosTokenizer.from_pretrained(tokenizer_id)
    model = Kronos.from_pretrained(model_id)
    predictor = KronosPredictor(model, tokenizer, device=device, max_context=int(max_context))
    load_time_ms = int(round((time.perf_counter() - t0) * 1000))
    _lab_models[key] = {
        "predictor": predictor,
        "device": device,
        "load_time_ms": load_time_ms,
    }
    return predictor, device, load_time_ms


def run_forecast_batch(req: dict):
    model_id = req.get("model") or "NeoQuasar/Kronos-small"
    tokenizer_id = req.get("tokenizer") or "NeoQuasar/Kronos-Tokenizer-base"
    max_context = int(req.get("maxContext") or 512)
    windows = req.get("windows") or []
    paths_n = max(1, int(req.get("paths") or 1))
    T = float(req.get("T") if req.get("T") is not None else 1.0)
    top_p = float(req.get("topP") if req.get("topP") is not None else 0.9)
    sample_count = max(1, int(req.get("sampleCount") or 1))

    if not windows:
        raise ValueError("windows array is required")

    predictor, device, load_time_ms = ensure_lab_predictor(model_id, tokenizer_id, max_context)

    df_list = []
    x_ts_list = []
    y_ts_list = []
    pred_lens = []
    hist_lens = []
    for w in windows:
        candles = w.get("candles") or []
        future_ts = w.get("futureTimestamps") or []
        if len(candles) < 10 or not future_ts:
            raise ValueError("Each window requires >= 10 candles and non-empty futureTimestamps")
        df_list.append(pd.DataFrame(candles)[["open", "high", "low", "close", "volume"]].astype(float))
        x_ts_list.append(pd.Series(pd.to_datetime([int(c["time"]) for c in candles], unit="s", utc=True)))
        y_ts_list.append(pd.Series(pd.to_datetime([int(t) for t in future_ts], unit="s", utc=True)))
        pred_lens.append(len(future_ts))
        hist_lens.append(len(candles))

    results = []
    can_batch = paths_n == 1 and len(set(hist_lens)) == 1 and len(set(pred_lens)) == 1 and len(windows) > 1
    if can_batch:
        pred_dfs = predictor.predict_batch(
            df_list=df_list,
            x_timestamp_list=x_ts_list,
            y_timestamp_list=y_ts_list,
            pred_len=pred_lens[0],
            T=T,
            top_p=top_p,
            sample_count=sample_count,
            verbose=False,
        )
        for idx, pred_df in enumerate(pred_dfs):
            future_ts = windows[idx]["futureTimestamps"]
            results.append({"predictions": _df_to_candles(pred_df, future_ts)})
    else:
        for idx, w in enumerate(windows):
            future_ts = w["futureTimestamps"]
            if paths_n == 1:
                pred_df = predictor.predict(
                    df=df_list[idx],
                    x_timestamp=x_ts_list[idx],
                    y_timestamp=y_ts_list[idx],
                    pred_len=len(future_ts),
                    T=T,
                    top_p=top_p,
                    sample_count=sample_count,
                    verbose=False,
                )
                results.append({"predictions": _df_to_candles(pred_df, future_ts)})
            else:
                path_list = []
                for _ in range(paths_n):
                    pred_df = predictor.predict(
                        df=df_list[idx],
                        x_timestamp=x_ts_list[idx],
                        y_timestamp=y_ts_list[idx],
                        pred_len=len(future_ts),
                        T=T,
                        top_p=top_p,
                        sample_count=1,
                        verbose=False,
                    )
                    path_list.append(_df_to_candles(pred_df, future_ts))
                results.append({"paths": path_list})

    return {
        "results": results,
        "device": device,
        "loadTimeMs": load_time_ms,
        "model": model_id,
        "tokenizer": tokenizer_id,
        "maxContext": max_context,
    }


def main():
    emit({"type": "ready", "cuda": bool(torch.cuda.is_available())})
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            if req.get("type") == "ping":
                emit({"type": "pong", "id": req_id, "modelLoaded": _cached["predictor"] is not None})
                continue
            if req.get("type") == "batch":
                res = run_forecast_batch(req)
                emit({"type": "result", "id": req_id, **res})
                continue
            res = run_forecast(req)
            emit({"type": "result", "id": req_id, **res})
        except Exception as exc:
            traceback.print_exc(file=sys.stderr)
            emit({
                "type": "error",
                "id": req_id,
                "error": str(exc),
                "fix": "Check internet connection (for first model download) and Kronos .venv.",
            })


if __name__ == "__main__":
    main()
