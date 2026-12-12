# YAMNet model attribution

DoggoCam includes `yamnet.fp16.onnx`, a float16-weight ONNX conversion of
Google's YAMNet environmental-audio classifier.

- Model source: [audiojs/yamnet](https://huggingface.co/audiojs/yamnet), pinned
  revision `32997c9`.
- Upstream implementation and weights: TensorFlow Models,
  `research/audioset/yamnet`, commit
  `c14bf9ad91962cf189f9f58db2132c06247fcd53`.
- Model SHA-256:
  `0a1f3b050ebfdfa651e78fb12714c3c1fe750ceebd58529818a1ddddec515688`.
- Code and weights license: Apache-2.0. Copyright 2019 The TensorFlow Authors.
- The AudioSet labels/ontology are subject to their own Creative Commons
  attribution/share-alike terms; DoggoCam uses the class name `Bark` provided
  by the `@audio/neural-tag` package and does not redistribute the label map.

YAMNet is a pretrained 521-class MobileNetV1 AudioSet classifier, not a
dog-specific model. Its per-class sigmoid scores are not calibrated
probabilities. The default `BARK_SCORE_THRESHOLD=0.25` is an operational
starting threshold and must be calibrated against representative household
and dog recordings before relying on alerts. `BARK_SCORE_THRESHOLD` accepts
values from 0 to 1.

Inference uses CPU ONNX Runtime with one intra-op and one inter-op thread.
The model file is 7.5 MB; ONNX Runtime adds native libraries to the container.
YAMNet evaluates approximately one-second 16 kHz mono frames and should be
benchmarked on the allocated Proxmox CPU before enabling multiple cameras.
