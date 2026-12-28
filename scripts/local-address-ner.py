"""Local-only Korean address tagger. Run 'python scripts/local-address-ner.py --prepare' once."""
import hashlib
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1] / ".work" / "ner"
# Original weights and tokenizer data from ChungRyeung (KoMask) and atonlee (Apache-2.0).
MODELS = {
    "komask": ("chungryeung/korean-pii-koelectra-small-ner-komask",
               "710c14544f44c5dfefbd056289f690c014c03c1a",
               "7cab7be4d6eae63ff9b4c25847a1539eab1f61f8f4457d02c7193adfb78f55da"),
    "atonlee": ("atonlee/koelectra-ko-pii-ner",
                "1e75c01e707232401883cf364151bbe2e560c708",
                "53cd2da73867d0a66ea2bec70b582d164115803788438bd63fd8a9ed365868e7"),
}


def weights(folder, expected):
    data = (folder / "model_int8.onnx").read_bytes()
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError("Invalid address model checksum")
    return data


def prepare():
    import subprocess
    import urllib.request
    import venv

    env = ROOT / "venv"
    venv.EnvBuilder(with_pip=False).create(env)
    python = env / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
    subprocess.run([sys.executable, "-m", "pip", "--python", str(python), "install",
                    "--disable-pip-version-check", "--only-binary=:all:", "--no-deps",
                    "numpy==2.3.5", "onnxruntime==1.32.0", "tokenizers==0.22.2"], check=True)
    for name, (repo, revision, expected) in MODELS.items():
        folder = ROOT / name
        folder.mkdir(exist_ok=True)
        metadata = ["label_map.json", "LICENSE", "NOTICE"] if name == "komask" else ["config.json"]
        for file in [*metadata, "tokenizer.json", "onnx/model_int8.onnx"]:
            url = f"https://huggingface.co/{repo}/resolve/{revision}/{file}"
            with urllib.request.urlopen(url, timeout=60) as response:
                data = response.read()
            path = folder / Path(file).name
            if file.endswith(".onnx") and hashlib.sha256(data).hexdigest() != expected:
                raise ValueError("Invalid address model checksum")
            path.write_bytes(data)
    print("Ready:", ROOT)


def load_model(name, expected):
    import numpy as np
    import onnxruntime as ort
    from tokenizers import Tokenizer

    folder = ROOT / name
    if name == "komask":
        labels = json.loads((folder / "label_map.json").read_bytes())
    else:
        labels = json.loads((folder / "config.json").read_bytes())["id2label"]
    addresses = {int(k) for k, v in labels.items() if v in ("B-ADDRESS", "I-ADDRESS")}
    if len(addresses) != 2:
        raise ValueError("Missing address labels")
    tokenizer = Tokenizer.from_file(str(folder / "tokenizer.json"))
    tokenizer.enable_truncation(max_length=512, stride=64)
    options = ort.SessionOptions()
    options.intra_op_num_threads = options.inter_op_num_threads = 1
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    session = ort.InferenceSession(weights(folder, expected), sess_options=options,
                                   providers=["CPUExecutionProvider"])
    inputs = {field.name for field in session.get_inputs()}

    def detect(text):
        tokens = tokenizer.encode(text)
        for window in [tokens, *tokens.overflowing]:
            values = {"input_ids": window.ids, "attention_mask": window.attention_mask,
                      "token_type_ids": window.type_ids}
            feed = {key: np.array([values[key]], dtype=np.int64) for key in inputs}
            logits = session.run(None, feed)[0][0]
            if not np.isfinite(logits).all() or logits.shape != (len(window.ids), len(labels)):
                raise ValueError("Invalid address model output")
            for tag, (a, b) in zip(logits.argmax(axis=1), window.offsets):
                if tag in addresses and b > a:
                    yield a, b
    return detect


def find_spans(text, models):
    spans = []
    for start, end in sorted(pair for detect in models for pair in detect(text)):
        if spans and not text[spans[-1][1]:start].strip():
            spans[-1][1] = max(spans[-1][1], end)
        else:
            spans.append([start, end])
    # Token offsets count code points. JS String.slice consumes UTF-16 code units.
    utf16 = [0]
    for char in text:
        utf16.append(utf16[-1] + (2 if ord(char) > 0xffff else 1))
    return [[utf16[a], utf16[b]] for a, b in spans]


def serve():
    models = [load_model(name, expected) for name, (_, _, expected) in MODELS.items()]
    for line in sys.stdin.buffer:
        text = json.loads(line)
        print(json.dumps(find_spans(text, models)), flush=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["--prepare"]:
        prepare()
    else:
        serve()
