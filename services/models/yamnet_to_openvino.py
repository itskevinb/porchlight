#!/usr/bin/env python3
"""YAMNet (Google, Apache-2.0) → OpenVINO FP32, for the sound service's glass-break and dog-bark check.

    python3 yamnet_to_openvino.py path/to/yamnet.h5 out_dir     (needs: pip install openvino h5py)

yamnet.h5 is the float Keras checkpoint from https://storage.googleapis.com/audioset/yamnet.h5 (linked from
github.com/tensorflow/models/tree/master/research/audioset/yamnet). Writes out_dir/yamnet.xml + .bin: the network
only, input [N, 96, 64] log-mel patches (services/sound/sound_classes.py makes them, exactly as YAMNet's features.py
does), output [N, 521] class scores (sigmoid). The waveform front end stays in numpy so no TensorFlow is needed here or
on the box. The graph is YAMNet's MobileNet v1 (yamnet.py): a 3x3 conv, 13 depthwise-separable blocks, batch norm
without scale (epsilon 1e-4), ReLU, global average pool, a dense layer ("logits") to 521 classes.

Checked 2026-11-30 against TensorFlow 2.22 running Google's yamnet.py with the same weights: largest score difference
below 1e-5 on silence, noise, a tone and real porch audio (docs/sound-classes.md).
"""
import sys
from pathlib import Path

import numpy as np

# (kind, stride, filters), from yamnet.py _YAMNET_LAYER_DEFS
LAYERS = [("conv", 2, 32), ("sep", 1, 64), ("sep", 2, 128), ("sep", 1, 128), ("sep", 2, 256), ("sep", 1, 256),
          ("sep", 2, 512), ("sep", 1, 512), ("sep", 1, 512), ("sep", 1, 512), ("sep", 1, 512), ("sep", 1, 512),
          ("sep", 2, 1024), ("sep", 1, 1024)]
EPS = 1e-4


def weights(h5_path: str) -> dict:
    import h5py
    out = {}
    with h5py.File(h5_path, "r") as f:
        def take(name, obj):
            if isinstance(obj, h5py.Dataset):  # "layer1/conv/bn/layer1/conv/bn/beta:0" → "layer1/conv/bn/beta"
                parts = name.split("/")
                out["/".join(parts[len(parts) // 2:]).removesuffix(":0")] = np.asarray(obj, np.float32)
        f.visititems(take)
    return out


def build(w: dict):
    import openvino as ov
    import openvino.opset13 as op

    def const(a):
        return op.constant(np.ascontiguousarray(a, np.float32))

    def bn_relu(x, name):  # center=True, scale=False
        mean, var, beta = w[f"{name}/moving_mean"], w[f"{name}/moving_variance"], w[f"{name}/beta"]
        k = 1 / np.sqrt(var + EPS)
        x = op.multiply(x, const(k.reshape(1, -1, 1, 1)))
        x = op.add(x, const((beta - mean * k).reshape(1, -1, 1, 1)))
        return op.relu(x)

    def conv(x, kernel, stride):  # Keras HWIO → OIHW; "same" padding = SAME_UPPER (TF pads the extra row at the end)
        return op.convolution(x, const(kernel.transpose(3, 2, 0, 1)), [stride, stride], [0, 0], [0, 0], [1, 1], "same_upper")

    def depthwise(x, kernel, stride):  # Keras [3, 3, C, 1] → [C, 1, 1, 3, 3]
        k = kernel[:, :, :, 0].transpose(2, 0, 1)[:, None, None, :, :]
        return op.group_convolution(x, const(k), [stride, stride], [0, 0], [0, 0], [1, 1], "same_upper")

    patches = op.parameter([-1, 96, 64], np.float32, name="patches")
    x = op.unsqueeze(patches, const(np.array([1])).output(0))  # NCHW, one channel
    x = op.convert(x, "f32")
    for i, (kind, stride, _) in enumerate(LAYERS, 1):
        if kind == "conv":
            x = bn_relu(conv(x, w[f"layer{i}/conv/kernel"], stride), f"layer{i}/conv/bn")
        else:
            x = bn_relu(depthwise(x, w[f"layer{i}/depthwise_conv/depthwise_kernel"], stride), f"layer{i}/depthwise_conv/bn")
            x = bn_relu(conv(x, w[f"layer{i}/pointwise_conv/kernel"], 1), f"layer{i}/pointwise_conv/bn")
    x = op.reduce_mean(x, op.constant(np.array([2, 3], np.int64)), keep_dims=False)
    x = op.add(op.matmul(x, const(w["logits/kernel"]), False, False), const(w["logits/bias"]))
    scores = op.sigmoid(x)
    scores.output(0).get_tensor().set_names({"scores"})
    return ov.Model([scores], [patches], "yamnet")


def main(h5: str, out: str) -> None:
    import openvino as ov
    model = build(weights(h5))
    Path(out).mkdir(parents=True, exist_ok=True)
    ov.save_model(model, str(Path(out) / "yamnet.xml"), compress_to_fp16=False)
    print(f"wrote {out}/yamnet.xml (+ .bin)")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
