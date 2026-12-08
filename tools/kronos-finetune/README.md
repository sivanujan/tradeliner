# Kronos Fine-Tuning Kit (Google Colab Free GPU)

This folder prepares Wickline's stored Binance USDT-M perpetual data for Kronos fine-tuning with a **strict chronological split** (`train <= dateA`, `val: dateA..dateB`, `test > dateB`). The `test` period is never included in `train_val.csv`.

## 1. Export Data Locally (Never runs automatically)

```powershell
cd C:\Users\Sivanujan_PC\Desktop\wickline
node tools/kronos-finetune/export.mjs --symbols BTCUSDT,ETHUSDT,SOLUSDT --tf 1h --dateA 2026-06-01 --dateB 2026-09-01 --outDir data/research/kronos-finetune/my_exp
```

This creates `train_val.csv`, `test.csv`, `split.json`, and `config.yaml` inside `data/research/kronos-finetune/my_exp/`.

## 2. Fine-Tune on Free Google Colab (T4 GPU)

Open a new Colab notebook with **Runtime → Change runtime type → T4 GPU**, then run:

```bash
git clone https://github.com/shiyu-coder/Kronos.git
cd Kronos
pip install -r requirements.txt
```

Upload `train_val.csv` to `Kronos/finetune_csv/data/train_val.csv` and `config.yaml` to `Kronos/finetune_csv/configs/my_exp.yaml`, then run:

```bash
cd finetune_csv
# Step 1: Fine-tune tokenizer
python finetune_tokenizer.py --config configs/my_exp.yaml
# Step 2: Fine-tune predictor (uses the fine-tuned tokenizer)
python finetune_base_model.py --config configs/my_exp.yaml
```

*(Or run `python train_sequential.py --config configs/my_exp.yaml` to run both in order.)*

## 3. Evaluate in Wickline Kronos Lab (Untouched Test Period Only)

Download `Kronos/finetune_csv/finetuned/my_exp/` (`tokenizer/best_model/` and `basemodel/best_model/`) to:
`C:\Users\Sivanujan_PC\Desktop\wickline\data\research\kronos-finetune\my_exp\` (keep `split.json` in that folder).

Restart or open **Kronos Lab** in Wickline, select **`Checkpoint: my_exp (test > 2026-09-01)`** in the Model dropdown, set **From** strictly after `dateB` (`2026-09-02`), and run Tests A/B/C.
