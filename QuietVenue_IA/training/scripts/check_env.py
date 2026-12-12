import sys
mods = {}
for m in ["tensorflow", "soxr", "resampy", "librosa", "soundfile", "yaml", "pandas", "matplotlib"]:
    try:
        mod = __import__(m)
        mods[m] = getattr(mod, "__version__", "ok")
    except Exception as e:
        mods[m] = f"FAIL: {e}"
print(mods)
import tensorflow as tf
print("TF", tf.__version__, "GPUs:", tf.config.list_physical_devices("GPU"))
print("python", sys.version)
