"use client";

import { Image, MessageCircle } from "lucide-react";
import { useState } from "react";

type ShareProductActionsProps = {
  title: string;
  description?: string;
  price?: string;
  productUrl: string;
  imageUrl?: string;
};

function isAbortError(error: unknown) {
  return error instanceof DOMException && error.name === "AbortError";
}

export function ShareProductActions({
  title,
  description,
  price,
  productUrl,
  imageUrl,
}: ShareProductActionsProps) {
  const [notice, setNotice] = useState("");

  function getShareData() {
    const url = new URL(productUrl, window.location.origin).toString();
    const parts = [title, price ? "Precio: " + price : "", description?.trim() || ""].filter(Boolean);
    return { url, text: parts.join("\n") };
  }

  async function handleImageShare() {
    setNotice("");
    const { url, text } = getShareData();

    if (typeof navigator.share === "function" && imageUrl && typeof File !== "undefined") {
      try {
        const response = await fetch(imageUrl, { mode: "cors", credentials: "omit" });
        if (!response.ok) throw new Error("No se pudo descargar la imagen");
        const blob = await response.blob();
        const mimeType = blob.type.startsWith("image/") ? blob.type : "image/jpeg";
        const extension = mimeType.split("/")[1]?.replace("jpeg", "jpg") || "jpg";
        const file = new File([blob], "producto-trendinshop." + extension, { type: mimeType });
        const shareText = text + "\n" + url;

        if (typeof navigator.canShare === "function" && navigator.canShare({ files: [file] })) {
          await navigator.share({ title, text: shareText, files: [file] });
          return;
        }
      } catch (error) {
        if (isAbortError(error)) return;
      }

      try {
        setNotice("No se pudo adjuntar la imagen desde este navegador. Puedes compartir el enlace por WhatsApp; mostrará la vista previa del producto.");
        await navigator.share({ title, text, url });
        return;
      } catch (error) {
        if (isAbortError(error)) return;
      }
    }

    setNotice("Este navegador no permite adjuntar la imagen. Se abrirá WhatsApp con los datos y el enlace del producto.");
    window.open("https://wa.me/?text=" + encodeURIComponent(text + "\n" + url), "_blank", "noopener,noreferrer");
  }

  function handleWhatsAppShare() {
    setNotice("");
    const { url, text } = getShareData();
    window.open("https://wa.me/?text=" + encodeURIComponent(text + "\n" + url), "_blank", "noopener,noreferrer");
  }

  return (
    <div className="share-product-actions">
      <button className="share-product-button share-product-status" type="button" onClick={() => void handleImageShare()}>
        <Image size={14} />
        Compartir imagen
      </button>
      <button className="share-product-button" type="button" onClick={handleWhatsAppShare}>
        <MessageCircle size={14} />
        WhatsApp
      </button>
      {notice ? <span className="share-product-notice" role="status">{notice}</span> : null}
    </div>
  );
}
