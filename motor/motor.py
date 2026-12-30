"""Motor de vídeo propio: una foto y una voz entran, el artista cantando sale. Se instala en Modal (docs/MOTOR_PROPIO.md).

La máquina con GPU solo se enciende para hacer un vídeo y se apaga sola. Antes de encenderla se reserva su tiempo:
si no cabe en MOTOR_HORAS al mes, el encargo se rechaza y no se gasta nada.
"""
import os
import time
from datetime import datetime, timezone

import modal

from flujo import MODELOS, TAMANOS, flujo, segundos_gpu

RAIZ, HORAS, MAX_SEGUNDOS = "/opt/ComfyUI", float(os.environ.get("MOTOR_HORAS", "10")), 60.5
base = modal.Image.debian_slim(python_version="3.12").pip_install("fastapi==0.128.0", "python-multipart==0.0.21", "huggingface_hub==1.3.1").env({"MOTOR_HORAS": str(HORAS)}).add_local_python_source("flujo", copy=True)
maquina = (
    modal.Image.debian_slim(python_version="3.12").apt_install("git", "ffmpeg", "libgl1", "libglib2.0-0")
    .run_commands(
        f"git clone -q https://github.com/comfyanonymous/ComfyUI {RAIZ} && git -C {RAIZ} checkout -q 2c75dc1b379a59e0880619d029607af5169a62ef",
        f"git clone -q https://github.com/PedroMarinhoDev/ComfyUI-LongCat-Avatar {RAIZ}/custom_nodes/ComfyUI-LongCat-Avatar && git -C {RAIZ}/custom_nodes/ComfyUI-LongCat-Avatar checkout -q 31fbd2209aeaa4c81534a23266f635832336d211",
        f"pip install -q torch torchvision torchaudio && pip install -q -r {RAIZ}/requirements.txt")
    .env({"MOTOR_HORAS": str(HORAS)}).add_local_python_source("flujo", copy=True)
)
app = modal.App("ai-music-empire-motor")
pesos = modal.Volume.from_name("empire-motor-modelos", create_if_missing=True)
cuenta = modal.Dict.from_name("empire-motor-cuenta", create_if_missing=True)
clave = modal.Secret.from_name("empire-motor", required_keys=["MOTOR_KEY"])
mes = lambda: datetime.now(timezone.utc).strftime("%Y-%m")


def usado() -> float:
    return sum(v for k, v in cuenta.items() if k.startswith(mes() + ":"))


@app.function(image=base, volumes={"/modelos": pesos}, timeout=3600)
def descargar():
    """Baja los modelos una sola vez, unos 26 GB, sin usar GPU."""
    import shutil
    from huggingface_hub import hf_hub_download
    for carpeta, (repo, version, archivos) in MODELOS.items():
        os.makedirs(f"/modelos/{carpeta}", exist_ok=True)
        for a in archivos:
            destino = f"/modelos/{carpeta}/{os.path.basename(a)}"
            if os.path.exists(destino):
                continue
            shutil.copyfile(hf_hub_download(repo, a, revision=version, cache_dir="/tmp/hf"), destino + ".parte")
            os.rename(destino + ".parte", destino)
            pesos.commit()
            print("listo", destino)


@app.cls(image=maquina, gpu="L40S", cpu=4, memory=32768, volumes={"/modelos": pesos}, timeout=5400, startup_timeout=600, max_containers=1, scaledown_window=30, retries=0)
class Motor:
    @modal.enter()
    def arranca(self):
        import subprocess
        import urllib.request
        with open(f"{RAIZ}/extra_model_paths.yaml", "w") as f:
            f.write("empire:\n  base_path: /modelos\n" + "".join(f"  {c}: {c}\n" for c in ("diffusion_models", "loras", "audio_encoders", "text_encoders", "vae")))
        self.comfy = subprocess.Popen(["python", "main.py", "--listen", "127.0.0.1", "--port", "8188", "--use-ck-attention", "--disable-auto-launch"], cwd=RAIZ)
        for _ in range(280):
            if self.comfy.poll() is not None:
                raise RuntimeError("ComfyUI no arrancó")
            try:
                urllib.request.urlopen("http://127.0.0.1:8188/system_stats", timeout=5)
                return
            except OSError:
                time.sleep(2)
        raise RuntimeError("ComfyUI tardó demasiado en arrancar")

    def pide(self, ruta: str, datos=None):
        import json
        import urllib.error
        import urllib.request
        try:
            r = urllib.request.Request(f"http://127.0.0.1:8188{ruta}", None if datos is None else json.dumps(datos).encode(), {"content-type": "application/json"})
            return json.loads(urllib.request.urlopen(r, timeout=60).read())
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"ComfyUI rechazó el encargo: {e.read().decode()[:1500]}") from None

    @modal.method()
    def canta(self, ficha: str, imagen: bytes, voz: bytes, texto: str, forma: str, hd: bool, semilla: int) -> bytes:
        t0 = time.time()
        try:
            for nombre, datos in ((f"{semilla}.png", imagen), (f"{semilla}.wav", voz)):
                with open(f"{RAIZ}/input/{nombre}", "wb") as f:
                    f.write(datos)
            encargo = self.pide("/prompt", {"prompt": flujo(f"{semilla}.png", f"{semilla}.wav", texto, forma, hd, semilla)})["prompt_id"]
            while True:
                time.sleep(3)
                if self.comfy.poll() is not None:
                    raise RuntimeError("ComfyUI se cerró a mitad del vídeo")
                h = self.pide(f"/history/{encargo}").get(encargo)
                if not h:
                    continue
                if h["status"]["status_str"] != "success":
                    raise RuntimeError(next((d.get("exception_message", "") for t, d in h["status"]["messages"] if t == "execution_error"), "error sin detalle")[:500])
                sale = next(x for v in h["outputs"]["guarda"].values() if isinstance(v, list) for x in v if isinstance(x, dict) and "filename" in x)
                with open(os.path.join(RAIZ, "output", sale.get("subfolder", ""), sale["filename"]), "rb") as f:
                    video = f.read()
                print(f"vídeo hecho en {time.time() - t0:.0f} s de máquina")
                return video
        finally:
            # Se cambia la reserva por lo gastado, más arranque y apagado.
            cuenta[ficha] = time.time() - t0 + 180


@app.function(image=base, secrets=[clave], max_containers=2)
@modal.concurrent(max_inputs=20)
@modal.asgi_app()
def web():
    import hmac
    import io
    import secrets
    import wave

    from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Response, UploadFile

    def entra(authorization: str = Header("")):
        if not hmac.compare_digest(authorization.encode(), f"Bearer {os.environ['MOTOR_KEY']}".encode()):
            raise HTTPException(401, "Clave incorrecta")

    api = FastAPI(dependencies=[Depends(entra)], docs_url=None, redoc_url=None, openapi_url=None)

    @api.get("/estado")
    def estado():
        return {"horas_usadas": round(usado() / 3600, 2), "horas_mes": HORAS}

    @api.post("/videos")
    def crear(imagen: UploadFile = File(), voz: UploadFile = File(), texto: str = Form(max_length=4000), forma: str = Form(), hd: bool = Form(False)):
        if (forma, hd) not in TAMANOS:
            raise HTTPException(400, "Forma desconocida")
        foto, audio = imagen.file.read(20_000_001), voz.file.read(60_000_001)
        if len(foto) > 20_000_000 or len(audio) > 60_000_000:
            raise HTTPException(413, "La foto o la voz pesan demasiado")
        try:
            with wave.open(io.BytesIO(audio)) as w:
                duracion = w.getnframes() / w.getframerate()
        except (wave.Error, EOFError, ZeroDivisionError):
            raise HTTPException(400, "La voz tiene que ser un WAV") from None
        if not 1 <= duracion <= MAX_SEGUNDOS:
            raise HTTPException(400, "La voz tiene que durar entre 1 y 60 segundos")
        reserva, semilla = segundos_gpu(duracion, hd), secrets.randbelow(2**48)
        ficha = f"{mes()}:{semilla}"
        cuenta[ficha] = reserva
        if usado() > HORAS * 3600:
            cuenta.pop(ficha)
            raise HTTPException(429, f"Tu motor ha llegado al tope de {HORAS:g} horas de este mes. No se ha gastado nada.")
        try:
            return {"id": Motor().canta.spawn(ficha, foto, audio, texto, forma, hd, semilla).object_id}
        except Exception:
            cuenta.pop(ficha)
            raise

    def mira(id: str):
        try:
            return modal.FunctionCall.from_id(id).get(timeout=0), None
        except (TimeoutError, modal.exception.TimeoutError) as e:
            # Un trabajo que agotó su tiempo no es lo mismo que uno que aún no ha acabado.
            return None, "tardó demasiado" if isinstance(e, modal.exception.FunctionTimeoutError) else None
        except modal.exception.NotFoundError:
            raise HTTPException(404, "Ese encargo no existe") from None
        except Exception as e:
            return None, str(e)[:500] or type(e).__name__

    @api.get("/videos/{id}")
    def ver(id: str):
        video, error = mira(id)
        return {"estado": "listo"} if video else {"estado": "error", "detail": error} if error else {"estado": "haciendo"}

    @api.get("/videos/{id}/archivo")
    def archivo(id: str):
        video, _ = mira(id)
        if not video:
            raise HTTPException(409, "Todavía no está")
        return Response(video, media_type="video/mp4")

    return api
