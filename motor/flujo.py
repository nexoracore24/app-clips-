"""El encargo que recibe ComfyUI. Aparte de motor.py para poder comprobarlo sin GPU."""
import math

MODELOS = {  # carpeta de ComfyUI/models: (repositorio, versión fija, archivo)
    "diffusion_models/longcat-video-avatar": ("PedroMarinhoDev/LongCat-Video-Avatar-1.6-ComfyUI", "229fc63c857ab7c2a0cac1e20e25b5b3b356d57b", ["diffusion_models/longcat-video-avatar/longcat_video_avatar_1.6_int8_convrot.safetensors"]),
    "loras/longcat-video-avatar": ("PedroMarinhoDev/LongCat-Video-Avatar-1.6-ComfyUI", "229fc63c857ab7c2a0cac1e20e25b5b3b356d57b", ["loras/longcat-video-avatar/longcat_video_avatar_1.6_dmd_lora_bf16.safetensors", "loras/longcat-video-avatar/longcat_video_avatar_1.6_opsd_lora_bf16.safetensors"]),
    "audio_encoders": ("PedroMarinhoDev/LongCat-Video-Avatar-1.6-ComfyUI", "229fc63c857ab7c2a0cac1e20e25b5b3b356d57b", ["audio_encoders/whisper_large_v3_encoder_fp16.safetensors"]),
    "text_encoders": ("Comfy-Org/Wan-2.1", "ddc3310a3aea914622253a6ef0f14b114ef62f3d", ["split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors"]),
    "vae": ("Comfy-Org/Wan-2.1", "ddc3310a3aea914622253a6ef0f14b114ef62f3d", ["split_files/vae/wan_2.1_vae.safetensors"]),
}
# Lados múltiplos de 16. Los tiempos publicados son para tamaños casi iguales a estos.
TAMANOS = {("9:16", False): (480, 832), ("16:9", False): (832, 480), ("9:16", True): (720, 1280), ("16:9", True): (1280, 720)}


def segundos_gpu(duracion: float, hd: bool) -> int:
    """Tiempo de máquina que se reserva. Parte de lo publicado para una RTX 4090 (5,1 y 20,9 s por paso, 8 pasos por tramo), con margen."""
    tramos = 1 + math.ceil(max(0.0, duracion * 25 - 93) / 80)
    return round(240 + tramos * (225 if hd else 65))


def flujo(imagen: str, voz: str, texto: str, forma: str, hd: bool, semilla: int) -> dict:
    ancho, alto = TAMANOS[(forma, hd)]
    n = lambda tipo, **entradas: {"class_type": tipo, "inputs": entradas}
    lora = "longcat-video-avatar/longcat_video_avatar_1.6_%s_lora_bf16.safetensors"
    return {
        "modelo": n("LongCatAvatarModelLoader", unet_name="longcat-video-avatar/longcat_video_avatar_1.6_int8_convrot.safetensors"),
        "texto": n("CLIPLoader", clip_name="umt5_xxl_fp8_e4m3fn_scaled.safetensors", type="wan", device="default"),
        "pide": n("CLIPTextEncode", clip=["texto", 0], text=texto),
        "vae": n("VAELoader", vae_name="wan_2.1_vae.safetensors"),
        "foto": n("LoadImage", image=imagen),
        "voz": n("LoadAudio", audio=voz),
        "oido": n("AudioEncoderLoader", audio_encoder_name="whisper_large_v3_encoder_fp16.safetensors"),
        "escucha": n("LongCatAvatarAudioEncode", audio_encoder=["oido", 0], audio=["voz", 0]),
        "video": n("LongCatAvatarVideo", model=["modelo", 0], positive=["pide", 0], vae=["vae", 0], audio_features=["escucha", 0], audio=["voz", 0], dmd_lora=lora % "dmd", opsd_lora=lora % "opsd",
                   seed=semilla, width=ancho, height=alto, start_image=["foto", 0], max_segments=0, sampler_name="euler", mix_steps=4, mix_alpha=1.0, ref_img_index=10, encoder="h264"),
        "guarda": n("SaveVideo", video=["video", 0], filename_prefix="empire", format="mp4", **{"format.codec": "auto"}),
    }
