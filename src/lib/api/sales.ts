import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import mongoose from "mongoose";
import { connectMongoDB } from "@/lib/db/mongodb";
import { CustomerModel } from "@/models/Customer";
import { CustomerIdentityModel } from "@/models/CustomerIdentity";
import { PublicCartShareModel } from "@/models/PublicCartShare";
import { InventoryMovementModel } from "@/models/InventoryMovement";
import { ProductModel } from "@/models/Product";
import { ProductVariantModel } from "@/models/ProductVariant";
import { PublicOrderModel } from "@/models/PublicOrder";
import { ResellerCatalogItemModel } from "@/models/ResellerCatalogItem";
import { ResellerComboModel } from "@/models/ResellerCombo";
import { SaleModel } from "@/models/Sale";
import { SalePaymentModel } from "@/models/SalePayment";
import { ResellerSupplierPaymentModel } from "@/models/ResellerSupplierPayment";
import { UserModel } from "@/models/User";

type SaleLineInput = { variantId: string; quantity: number; unitPrice?: unknown; lineTotal?: unknown; comboId?: string; comboTitle?: string; comboGroupId?: string };
type ProductRecord = {
  _id: mongoose.Types.ObjectId;
  title: string;
  sku: string;
  wholesalePrice: number;
  purchasePrice: number;
  isActive?: boolean;
};
type VariantRecord = {
  _id: mongoose.Types.ObjectId;
  productId: mongoose.Types.ObjectId;
  label: string;
  sku: string;
  options?: { name: string; value: string }[];
  stock: number;
  purchasePrice?: number | null;
  wholesalePrice?: number | null;
  isActive?: boolean;
};
type CatalogPriceRecord = { productId: mongoose.Types.ObjectId; sellingPrice: number; isActive: boolean; variantPrices?: { variantId: mongoose.Types.ObjectId | string; sellingPrice: number }[] };
type CustomerRecord = {
  _id: mongoose.Types.ObjectId;
  documentId: string;
  firstName: string;
  lastName: string;
  phone: string;
  email?: string;
  address?: string;
};

type SharedCartSource = {
  items: any[];
  isActive: boolean;
  save(options?: { session?: mongoose.ClientSession }): Promise<unknown>;
};

type PublicOrderSource = {
  _id: mongoose.Types.ObjectId;
  resellerId: mongoose.Types.ObjectId;
  resellerRole: "ADMIN" | "RESELLER";
  status: "PENDING" | "IN_PROGRESS" | "CANCELLED" | "CONVERTED";
  items: any[];
  customer: {
    documentId?: string;
    firstName: string;
    lastName?: string;
    phone: string;
    email?: string;
    address?: string;
  };
  saleId: mongoose.Types.ObjectId | null;
  convertedAt: Date | null;
  save(options?: { session?: mongoose.ClientSession }): Promise<unknown>;
};

function expandComboSnapshot(item: any, groupId: string): Record<string, unknown>[] {
  const components = Array.isArray(item.components) ? item.components : [];
  if (components.length < 2 || components.length > 5) fail("El combo no tiene un detalle válido de productos.", 409, "COMBO_SNAPSHOT_INVALID");
  const quantity = Number(item.quantity);
  const totalRevenue = toCents(Number(item.unitPrice) * quantity);
  const weights = components.map((component: any) =>
    Math.max(1, toCents(Number(component.unitCost ?? 0) * Number(component.quantity) * quantity)),
  );
  const totalWeight = weights.reduce((sum: number, value: number) => sum + value, 0);
  let allocated = 0;
  return components.map((component: any, index: number) => {
    const componentQuantity = Number(component.quantity) * quantity;
    const lineTotalCents = index === components.length - 1
      ? totalRevenue - allocated
      : Math.min(totalRevenue - allocated, Math.max(1, Math.round(totalRevenue * weights[index] / totalWeight)));
    allocated += lineTotalCents;
    return {
      variantId: String(component.variantId),
      quantity: componentQuantity,
      unitPrice: fromCents(Math.max(1, Math.round(lineTotalCents / componentQuantity))),
      lineTotal: fromCents(lineTotalCents),
      comboId: String(item.comboId),
      comboTitle: String(item.comboTitle || item.productTitle || "Combo"),
      comboGroupId: groupId,
    };
  });
}

class SaleRequestError extends Error {
  status: number;
  code: string;
  isSaleRequestError = true;

  constructor(message: string, status = 400, code = "BAD_REQUEST") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function fail(message: string, status = 400, code = "BAD_REQUEST"): never {
  throw new SaleRequestError(message, status, code);
}

function errorResponse(message: string, status = 400, code = "BAD_REQUEST") {
  return NextResponse.json({ ok: false, error: code, message }, { status });
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function toCents(value: number) {
  return Math.round((value + Number.EPSILON) * 100);
}

function fromCents(value: number) {
  return Number((value / 100).toFixed(2));
}

function parsePrice(value: unknown) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? fromCents(toCents(number)) : null;
}

function createSaleNumber() {
  return "TS-" + Date.now().toString(36).toUpperCase() + "-" + randomBytes(3).toString("hex").toUpperCase();
}

function serializeSale(input: unknown, userRole: string) {
  const sale = input as Record<string, any>;
  const value = typeof sale.toObject === "function" ? sale.toObject() as Record<string, any> : sale;
  const items = (Array.isArray(value.items) ? value.items : []).map((rawItem: Record<string, any>) => {
    const unitProfit = fromCents(toCents(Number(rawItem.unitPrice)) - toCents(Number(rawItem.unitCost)));
    const safeItem: Record<string, any> = {
      ...rawItem,
      unitProfit,
      lineProfit: fromCents(toCents(Number(rawItem.lineTotal)) - toCents(Number(rawItem.lineCostTotal))),
      variantId: String(rawItem.variantId),
      productId: String(rawItem.productId),
    };
    if (userRole === "ADMIN") return safeItem;
    const {
      unitCost: _unitCost,
      lineCostTotal: _lineCostTotal,
      ...resellerItem
    } = safeItem;
    return { ...resellerItem, wholesaleUnitCost: rawItem.unitCost, wholesaleLineCostTotal: rawItem.lineCostTotal };
  });

  const result: Record<string, unknown> = {
    _id: String(value._id),
    saleNumber: value.saleNumber,
    customerId: value.customerId ? String(value.customerId) : null,
    customerSnapshot: value.customerSnapshot,
    items,
    subtotal: value.subtotal,
    total: value.total,
    amountPaid: value.amountPaid,
    balanceDue: value.balanceDue,
    paymentStatus: value.paymentStatus,
    note: value.note ?? "",
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    profit: value.grossProfit,
    saleStatus: value.saleStatus ?? (value.isActive === false ? "CANCELLED" : "ACTIVE"),
    cancellationReason: value.cancellationReason ?? "",
    cancelledAt: value.cancelledAt ?? null,
    isActive: value.isActive !== false,
  };
  if (userRole === "ADMIN") result.totalCost = value.totalCost;
  return result;
}

function readSaleLines(value: unknown): SaleLineInput[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 150) return null;
  const result: SaleLineInput[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return null;
    const row = entry as Record<string, unknown>;
    const variantId = text(row.variantId);
    const quantity = Number(row.quantity);
    const comboId = text(row.comboId);
    const comboGroupId = text(row.comboGroupId);
    if (!mongoose.isValidObjectId(variantId) || !Number.isInteger(quantity) || quantity < 1 || quantity > 10000 ||
        (comboId && !mongoose.isValidObjectId(comboId)) || (comboGroupId && comboGroupId.length > 180)) return null;
    const key = variantId + "|" + (comboGroupId || "PRODUCT");
    if (seen.has(key)) return null;
    seen.add(key);
    result.push({
      variantId, quantity, unitPrice: row.unitPrice, lineTotal: row.lineTotal,
      comboId: comboId || undefined, comboTitle: text(row.comboTitle).slice(0, 120) || undefined,
      comboGroupId: comboGroupId || undefined,
    });
  }
  return result;
}

export async function listSaleResellers(userRole: string) {
  if (userRole !== "ADMIN") return errorResponse("No tienes permiso para consultar revendedores.", 403, "FORBIDDEN");
  try {
    await connectMongoDB();
    const resellers = await UserModel.find({ role: "RESELLER", isActive: true })
      .select("_id firstName lastName storeName documentId")
      .sort({ firstName: 1, lastName: 1 })
      .lean() as unknown as { _id: mongoose.Types.ObjectId; firstName: string; lastName: string; storeName?: string; documentId?: string }[];
    return NextResponse.json({
      ok: true,
      resellers: resellers.map((reseller) => ({
        id: String(reseller._id),
        name: reseller.storeName?.trim() || [reseller.firstName, reseller.lastName].filter(Boolean).join(" "),
        documentId: reseller.documentId ?? "",
      })),
    }, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (error) {
    console.error("[SALE_RESELLERS]", error);
    return errorResponse("No pudimos cargar los revendedores.", 500, "INTERNAL_ERROR");
  }
}

export async function getSaleOptions(request: Request, userId: string, userRole: string) {
  try {
    await connectMongoDB();

    let catalogItems: CatalogPriceRecord[] = [];
    let productIds: mongoose.Types.ObjectId[];

    if (userRole !== "RESELLER" && userRole !== "ADMIN") {
      return errorResponse("No tienes permiso para registrar ventas.", 403, "FORBIDDEN");
    }

    const requestedResellerId = text(new URL(request.url).searchParams.get("resellerId"));
    let pricingOwnerId = userId;
    let pricingOwnerRole = userRole;
    if (userRole === "ADMIN" && requestedResellerId) {
      if (!mongoose.isValidObjectId(requestedResellerId)) return errorResponse("El revendedor seleccionado no es válido.", 400, "INVALID_RESELLER_ID");
      const reseller = await UserModel.findOne({ _id: requestedResellerId, role: "RESELLER", isActive: true }).select("_id").lean();
      if (!reseller) return errorResponse("El revendedor seleccionado no está activo.", 404, "RESELLER_NOT_FOUND");
      pricingOwnerId = requestedResellerId;
      pricingOwnerRole = "RESELLER";
    }
    catalogItems = await ResellerCatalogItemModel.find({ resellerId: pricingOwnerId, isActive: true })
      .select("productId sellingPrice isActive variantPrices")
      .lean() as unknown as CatalogPriceRecord[];

    if (pricingOwnerRole === "RESELLER") {
      productIds = catalogItems.map((item) => item.productId);
    } else {
      productIds = await ProductModel.find({ isActive: true }).distinct("_id");
    }

    if (!productIds.length) return NextResponse.json({ ok: true, items: [] });

    const [products, variants] = await Promise.all([
      ProductModel.find({ _id: { $in: productIds }, isActive: true })
        .select("title sku wholesalePrice")
        .lean() as unknown as Promise<ProductRecord[]>,
      ProductVariantModel.find({ productId: { $in: productIds }, isActive: true, stock: { $gt: 0 } })
        .select("productId label sku options stock wholesalePrice")
        .sort({ updatedAt: -1 })
        .lean() as unknown as Promise<VariantRecord[]>,
    ]);

    const productsById = new Map<string, ProductRecord>();
    for (const product of products) productsById.set(String(product._id), product);

    const catalogByProductId = new Map<string, CatalogPriceRecord>();
    for (const item of catalogItems) catalogByProductId.set(String(item.productId), item);
    const items = variants.flatMap((variant) => {
      const productId = String(variant.productId);
      const product = productsById.get(productId);
      if (!product || variant.stock <= 0) return [];
      const catalogItem = catalogByProductId.get(productId);
      if (pricingOwnerRole === "RESELLER" && !catalogItem) return [];

      return [{
        variantId: String(variant._id),
        productId,
        productTitle: product.title,
        productSku: product.sku,
        variantLabel: variant.label,
        variantSku: variant.sku,
        options: variant.options ?? [],
        stock: variant.stock,
        defaultUnitPrice: catalogItem
          ? (catalogItem.variantPrices?.find((price) => String(price.variantId) === String(variant._id))?.sellingPrice ?? catalogItem.sellingPrice)
          : (variant.wholesalePrice ?? product.wholesalePrice),
        canEditPrice: pricingOwnerRole === "ADMIN",
      }];
    });

    items.sort((a, b) => a.productTitle.localeCompare(b.productTitle) || a.variantLabel.localeCompare(b.variantLabel));
    return NextResponse.json({ ok: true, items });
  } catch (error) {
    console.error("[SALES_OPTIONS]", error);
    return errorResponse("No pudimos cargar los productos para la venta.", 500, "INTERNAL_ERROR");
  }
}

export async function listSales(request: Request, userId: string, userRole: string) {
  try {
    await connectMongoDB();
    const url = new URL(request.url);
    const page = Math.max(1, Math.trunc(Number(url.searchParams.get("page") || 1) || 1));
    const limit = Math.min(100, Math.max(1, Math.trunc(Number(url.searchParams.get("limit") || 25) || 25)));
    const query = text(url.searchParams.get("q")).slice(0, 100);
    const paymentStatus = text(url.searchParams.get("paymentStatus")).toUpperCase();
    const saleStatus = text(url.searchParams.get("saleStatus")).toUpperCase();
    const from = text(url.searchParams.get("from"));
    const to = text(url.searchParams.get("to"));
    const filter: Record<string, unknown> = {
      ownerId: userId,
      $or: [{ isActive: true }, { isActive: false, saleStatus: "CANCELLED" }],
    };

    const andFilters: Record<string, unknown>[] = [];
    if (query) {
            const specialCharacters = [String.fromCharCode(92), "^", "$", ".", "*", "+", "?", "(", ")", "[", "]", "{", "}", "|"];
      const escaped = query.split("").map((character) => specialCharacters.includes(character) ? String.fromCharCode(92) + character : character).join("");
      const pattern = new RegExp(escaped, "i");
      andFilters.push({ $or: [
        { saleNumber: pattern },
        { "customerSnapshot.firstName": pattern },
        { "customerSnapshot.lastName": pattern },
        { "customerSnapshot.documentId": pattern },
        { "items.productTitle": pattern },
        { "items.variantLabel": pattern },
        { "items.productSku": pattern },
        { "items.variantSku": pattern },
      ] });
    }
    if (from || to) {
      const createdAt: Record<string, Date> = {};
      if (from && !Number.isNaN(Date.parse(from))) createdAt.$gte = new Date(from + "T00:00:00.000Z");
      if (to && !Number.isNaN(Date.parse(to))) createdAt.$lte = new Date(to + "T23:59:59.999Z");
      if (Object.keys(createdAt).length) andFilters.push({ createdAt });
    }
    if (saleStatus === "CANCELLED") andFilters.push({ saleStatus: "CANCELLED", isActive: false });
    else {
      andFilters.push({ isActive: true });
      if (["UNPAID", "PARTIAL", "PAID"].includes(paymentStatus)) andFilters.push({ paymentStatus });
    }
    if (andFilters.length) filter.$and = andFilters;

    const [sales, total, summaryRows] = await Promise.all([
      SaleModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      SaleModel.countDocuments(filter),
      SaleModel.aggregate([
        { $match: { ...filter, ownerId: new mongoose.Types.ObjectId(userId), isActive: true } },
        { $group: {
          _id: null,
          count: { $sum: 1 },
          total: { $sum: "$total" },
          amountPaid: { $sum: "$amountPaid" },
          balanceDue: { $sum: "$balanceDue" },
          profit: { $sum: "$grossProfit" },
        } },
      ]).exec(),
    ]);
    const summary = summaryRows[0] ?? {};
    return NextResponse.json({
      ok: true,
      sales: sales.map((sale) => serializeSale(sale, userRole)),
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
      summary: {
        count: summary.count ?? 0,
        total: Number(Number(summary.total ?? 0).toFixed(2)),
        amountPaid: Number(Number(summary.amountPaid ?? 0).toFixed(2)),
        balanceDue: Number(Number(summary.balanceDue ?? 0).toFixed(2)),
        profit: Number(Number(summary.profit ?? 0).toFixed(2)),
      },
    }, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (error) {
    console.error("[SALES_LIST]", error);
    return errorResponse("No pudimos cargar las ventas.", 500, "INTERNAL_ERROR");
  }
}

export async function cancelSale(request: Request, saleId: string, userId: string, userRole: string) {
  if (userRole !== "ADMIN" && userRole !== "RESELLER") {
    return errorResponse("No tienes permiso para anular ventas.", 403, "FORBIDDEN");
  }
  if (!mongoose.isValidObjectId(saleId)) return errorResponse("La venta seleccionada no es válida.", 400, "INVALID_SALE_ID");

  let session: mongoose.ClientSession | null = null;
  try {
    const body = await request.json() as Record<string, unknown>;
    const reason = text(body.reason).slice(0, 500);
    if (reason.length < 3) return errorResponse("Indica el motivo de la anulación para conservar el historial.");
    await connectMongoDB();

    const transactionSession = await mongoose.startSession();
    session = transactionSession;
    let cancelled: Record<string, unknown> | null = null;
    await transactionSession.withTransaction(async () => {
      const saleFilter = userRole === "ADMIN"
        ? { _id: saleId, isActive: true }
        : { _id: saleId, ownerId: userId, isActive: true };
      const sale = await SaleModel.findOne(saleFilter)
        .session(transactionSession).exec();
      if (!sale) fail("No encontramos una venta activa de tu cuenta.", 404, "SALE_NOT_FOUND");
      if (sale.saleStatus === "CANCELLED") fail("Esta venta ya está anulada.", 409, "SALE_ALREADY_CANCELLED");

      const hasCustomerPayments = await SalePaymentModel.exists({ saleId: sale._id }).session(transactionSession).exec();
      if (toCents(sale.amountPaid) > 0 || hasCustomerPayments) {
        fail("Esta venta ya tiene dinero recibido. Para proteger el historial financiero, no se puede anular hasta registrar el reembolso correspondiente.", 409, "SALE_HAS_CUSTOMER_PAYMENTS");
      }

      const hasSupplierPayments = await ResellerSupplierPaymentModel.exists({
        saleId: sale._id,
        status: { $ne: "REJECTED" },
      }).session(transactionSession).exec();
      const supplierPaid = (sale.items ?? []).some((item: { supplierAmountPaid?: number }) => toCents(Number(item.supplierAmountPaid ?? 0)) > 0);
      if (hasSupplierPayments || supplierPaid) {
        fail("Esta venta tiene un abono reportado o confirmado al administrador. Revisa ese movimiento antes de anularla.", 409, "SALE_HAS_SUPPLIER_PAYMENTS");
      }

      for (const item of sale.items) {
        const variantUpdate = await ProductVariantModel.updateOne(
          { _id: item.variantId },
          { $inc: { stock: item.quantity } },
          { session: transactionSession },
        ).exec();
        if (variantUpdate.matchedCount !== 1) fail("No pudimos devolver al inventario la variante de " + item.productTitle + ".", 409, "VARIANT_NOT_FOUND");
        await InventoryMovementModel.create([{
          variantId: item.variantId,
          delta: item.quantity,
          type: "RETURN",
          reason: "Anulación de " + sale.saleNumber + ": " + reason,
          referenceType: "SALE",
          referenceId: String(sale._id),
          performedBy: userId,
        }], { session: transactionSession });
      }

      sale.isActive = false;
      sale.saleStatus = "CANCELLED";
      sale.cancellationReason = reason;
      sale.cancelledAt = new Date();
      sale.cancelledBy = new mongoose.Types.ObjectId(userId);
      await sale.save({ session: transactionSession });
      await PublicOrderModel.updateOne(
        { saleId: sale._id, status: "CONVERTED" },
        { $set: { status: "CANCELLED" } },
        { session: transactionSession },
      ).exec();

      cancelled = {
        _id: String(sale._id),
        saleNumber: sale.saleNumber,
        saleStatus: sale.saleStatus,
        cancellationReason: sale.cancellationReason,
        cancelledAt: sale.cancelledAt,
      };
    });

    if (!cancelled) return errorResponse("No pudimos anular la venta.", 500, "SALE_CANCELLATION_FAILED");
    return NextResponse.json({ ok: true, sale: cancelled, message: "Venta anulada y existencias restauradas. El registro se conserva en el historial." });
  } catch (error) {
    if (error instanceof SaleRequestError) return errorResponse(error.message, error.status, error.code);
    console.error("[SALE_CANCEL]", error);
    return errorResponse("No pudimos anular la venta.", 500, "INTERNAL_ERROR");
  } finally {
    if (session) await session.endSession();
  }
}

export async function createSale(request: Request, userId: string, userRole: string) {
  if (userRole !== "ADMIN" && userRole !== "RESELLER") {
    return errorResponse("No tienes permiso para registrar ventas.", 403, "FORBIDDEN");
  }

  let session: mongoose.ClientSession | null = null;
  try {
    const body = await request.json() as Record<string, unknown>;
    const sharedCartToken = text(body.sharedCartToken);
    const lines = sharedCartToken ? null : readSaleLines(body.items);
    if (!sharedCartToken && !lines) {
      return errorResponse("Añade al menos un producto y revisa las variantes y cantidades.");
    }
    if (sharedCartToken && !/^[a-f0-9]{64}$/i.test(sharedCartToken)) {
      return errorResponse("El enlace compartido del carrito no es válido.", 400, "INVALID_SHARED_CART");
    }

    const sourcePublicOrderId = text(body.sourcePublicOrderId);
    if (sourcePublicOrderId && sharedCartToken) {
      return errorResponse("No combines un pedido existente con un carrito compartido.");
    }
    if (sourcePublicOrderId && !mongoose.isValidObjectId(sourcePublicOrderId)) {
      return errorResponse("El pedido público de origen no es válido.", 400, "INVALID_PUBLIC_ORDER_ID");
    }

    const customerId = text(body.customerId);
    const customerBody = body.customer && typeof body.customer === "object"
      ? body.customer as Record<string, unknown>
      : {};
    const submittedCustomer = {
      documentId: text(customerBody.documentId).toUpperCase().replace(/[.\s-]/g, ""),
      firstName: text(customerBody.firstName),
      lastName: text(customerBody.lastName),
      phone: text(customerBody.phone),
      email: text(customerBody.email).toLowerCase(),
      address: text(customerBody.address),
    };
    const customerDataConsent = body.customerDataConsent === true;
    const hasSubmittedCustomer = Boolean(submittedCustomer.documentId || submittedCustomer.firstName || submittedCustomer.lastName || submittedCustomer.phone);
    if (sharedCartToken || hasSubmittedCustomer) {
      if (!customerDataConsent) {
        return errorResponse("Confirma que tienes autorización del cliente para guardar sus datos.", 400, "CUSTOMER_DATA_CONSENT_REQUIRED");
      }
      if (!submittedCustomer.documentId || !submittedCustomer.firstName || !submittedCustomer.lastName || !submittedCustomer.phone ||
        submittedCustomer.documentId.length > 40 || submittedCustomer.firstName.length > 100 ||
        submittedCustomer.lastName.length > 100 || submittedCustomer.phone.length > 40 ||
        submittedCustomer.email.length > 200 || submittedCustomer.address.length > 300) {
        return errorResponse("Completa la cédula, nombre, apellido y teléfono del cliente.");
      }
      if (submittedCustomer.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(submittedCustomer.email)) {
        return errorResponse("El correo electrónico del cliente no es válido.");
      }
      if (customerId) return errorResponse("No combines un cliente guardado con datos manuales del cliente.");
    }
    if (customerId && !mongoose.isValidObjectId(customerId)) {
      return errorResponse("El cliente seleccionado no es válido.", 400, "INVALID_CUSTOMER_ID");
    }

    const initialPaymentValue = body.initialPayment === undefined || body.initialPayment === null || body.initialPayment === ""
      ? 0
      : Number(body.initialPayment);
    if (!Number.isFinite(initialPaymentValue) || initialPaymentValue < 0) {
      return errorResponse("El pago inicial debe ser cero o mayor.");
    }
    const initialPaymentCents = toCents(initialPaymentValue);
    const paymentMethod = text(body.paymentMethod || "CASH");
    if (!["CASH", "TRANSFER", "CARD", "OTHER"].includes(paymentMethod)) {
      return errorResponse("El método de pago no es válido.");
    }
    const note = text(body.note).slice(0, 500);
    await connectMongoDB();
    const requestedOwnerId = text(body.resellerId);
    const adminOwnSale = userRole === "ADMIN" && body.saleOwnerMode === "ADMIN" && !requestedOwnerId;
    let saleOwnerId = userId;
    let saleOwnerRole = userRole;
    if (userRole === "ADMIN" && requestedOwnerId) {
      if (!mongoose.isValidObjectId(requestedOwnerId)) return errorResponse("El revendedor seleccionado no es válido.", 400, "INVALID_RESELLER_ID");
      const reseller = await UserModel.findOne({ _id: requestedOwnerId, role: "RESELLER", isActive: true }).select("_id").lean();
      if (!reseller) return errorResponse("El revendedor seleccionado no está activo.", 404, "RESELLER_NOT_FOUND");
      saleOwnerId = requestedOwnerId;
      saleOwnerRole = "RESELLER";
    } else if (userRole === "RESELLER" && requestedOwnerId && requestedOwnerId !== userId) {
      return errorResponse("No puedes atribuir ventas a otra cuenta.", 403, "FORBIDDEN");
    }

    const transactionSession = await mongoose.startSession();
    session = transactionSession;
    let createdSale: unknown = null;

    await transactionSession.withTransaction(async () => {
      let sourceOrder: PublicOrderSource | null = null;
      let sharedCart: SharedCartSource | null = null;
      let effectiveLines = lines ?? [];
      const sourceOrderPriceByVariant = new Map<string, number>();
      const sharedCartPriceByVariant = new Map<string, number>();

      if (sharedCartToken) {
        sharedCart = await PublicCartShareModel.findOne({
          token: sharedCartToken,
          isActive: true,
          expiresAt: { $gt: new Date() },
        }).session(transactionSession).exec() as unknown as SharedCartSource | null;
        if (!sharedCart) fail("Este carrito ya se utilizó o caducó.", 404, "SHARED_CART_NOT_AVAILABLE");
        const originalResellerId = String((sharedCart as any).resellerId);
        if (userRole === "RESELLER" && originalResellerId !== userId) {
          fail("Este carrito no pertenece a tu catálogo.", 403, "SHARED_CART_OWNER_MISMATCH");
        }
        if (userRole === "ADMIN" && !requestedOwnerId && !adminOwnSale) {
          const originalReseller = await UserModel.findOne({ _id: originalResellerId, role: "RESELLER", isActive: true }).select("_id").session(transactionSession).lean();
          if (!originalReseller) fail("El revendedor que compartió el carrito ya no está activo.", 409, "RESELLER_NOT_FOUND");
          saleOwnerId = originalResellerId;
          saleOwnerRole = "RESELLER";
        }
        const rawSharedLines = sharedCart.items.flatMap((item: any, index: number) => {
          if (item.kind === "COMBO") return expandComboSnapshot(item, String(sharedCartToken) + ":" + index);
          sharedCartPriceByVariant.set(String(item.variantId), Number(item.unitPrice));
          return [{ variantId: String(item.variantId), quantity: Number(item.quantity) }];
        });
        const sharedLines = readSaleLines(rawSharedLines);
        if (!sharedLines) fail("El carrito compartido no contiene productos válidos.", 409, "SHARED_CART_ITEMS_INVALID");
        effectiveLines = sharedLines;
      }

      if (sourcePublicOrderId) {
        sourceOrder = await PublicOrderModel.findOne({
          _id: sourcePublicOrderId,
          resellerId: userId,
          resellerRole: userRole,
          isActive: true,
          status: { $in: ["PENDING", "IN_PROGRESS"] },
        }).session(transactionSession).exec() as unknown as PublicOrderSource | null;

        if (!sourceOrder) {
          fail("El pedido ya fue convertido, cancelado o no pertenece a tu catálogo.", 409, "PUBLIC_ORDER_NOT_CONVERTIBLE");
        }

        const orderLines = sourceOrder.items.flatMap((item: any, index: number) => {
          if (item.kind === "COMBO") return expandComboSnapshot(item, String(sourceOrder!._id) + ":" + index);
          sourceOrderPriceByVariant.set(String(item.variantId), Number(item.unitPrice));
          return [{
            variantId: String(item.variantId),
            quantity: Number(item.quantity),
            unitPrice: item.unitPrice,
            lineTotal: item.lineTotal,
          }];
        });
        const parsedOrderLines = readSaleLines(orderLines);
        if (!parsedOrderLines) fail("Los productos guardados en el pedido ya no son válidos.", 409, "PUBLIC_ORDER_ITEMS_INVALID");
        effectiveLines = parsedOrderLines;
      }

      let customer: CustomerRecord | null = null;
      if (hasSubmittedCustomer) {
        const savedCustomer = await CustomerModel.findOne({
          ownerId: saleOwnerId,
          documentId: submittedCustomer.documentId,
        }).session(transactionSession).exec();
        if (savedCustomer) {
          savedCustomer.firstName = submittedCustomer.firstName;
          savedCustomer.lastName = submittedCustomer.lastName;
          savedCustomer.phone = submittedCustomer.phone;
          savedCustomer.email = submittedCustomer.email;
          savedCustomer.address = submittedCustomer.address;
          savedCustomer.dataProcessingConsent = true;
          savedCustomer.dataProcessingConsentAt = savedCustomer.dataProcessingConsentAt ?? new Date();
          savedCustomer.isActive = true;
          await savedCustomer.save({ session: transactionSession });
          customer = savedCustomer.toObject() as unknown as CustomerRecord;
        } else {
          const [createdCustomer] = await CustomerModel.create([{
            ownerId: saleOwnerId,
            ...submittedCustomer,
            dataProcessingConsent: true,
            dataProcessingConsentAt: new Date(),
            isActive: true,
          }], { session: transactionSession });
          customer = createdCustomer.toObject() as unknown as CustomerRecord;
        }

        // Guest customer profiles have no login credentials. They remain private
        // and are only looked up through the seller-scoped customer directory.
        const identity = await CustomerIdentityModel.findOne({
          documentId: submittedCustomer.documentId,
        }).session(transactionSession).exec();
        if (!identity) {
          await CustomerIdentityModel.create([{
            ...submittedCustomer,
            sessionTokenHashes: [],
            convertedUserId: null,
            dataProcessingConsent: true,
            dataProcessingConsentAt: new Date(),
            notificationsWhatsAppConsent: false,
            notificationsEmailConsent: false,
            isActive: true,
          }], { session: transactionSession });
        } else if (!identity.convertedUserId) {
          identity.firstName = submittedCustomer.firstName;
          identity.lastName = submittedCustomer.lastName;
          identity.phone = submittedCustomer.phone;
          identity.email = submittedCustomer.email;
          identity.address = submittedCustomer.address;
          identity.dataProcessingConsent = true;
          identity.dataProcessingConsentAt = identity.dataProcessingConsentAt ?? new Date();
          identity.sessionTokenHashes = [];
          identity.isActive = true;
          await identity.save({ session: transactionSession });
        }
      } else if (customerId) {
        customer = await CustomerModel.findOne({
          _id: customerId,
          ownerId: saleOwnerId,
          isActive: true,
        }).session(transactionSession).lean() as unknown as CustomerRecord | null;
        if (!customer) fail("No encontramos al cliente seleccionado en tu directorio.", 404, "CUSTOMER_NOT_FOUND");
      }

      const variantIds = effectiveLines.map((line) => line.variantId);
      const uniqueVariantIds = [...new Set(variantIds)];
      const variants = await ProductVariantModel.find({
        _id: { $in: uniqueVariantIds },
        isActive: true,
      }).session(transactionSession).lean() as unknown as VariantRecord[];

      if (variants.length !== uniqueVariantIds.length) {
        fail("Una de las variantes ya no está disponible.", 409, "VARIANT_UNAVAILABLE");
      }

      const variantById = new Map<string, VariantRecord>();
      for (const variant of variants) variantById.set(String(variant._id), variant);
      const productIds = [...new Set(variants.map((variant) => String(variant.productId)))];
      const products = await ProductModel.find({ _id: { $in: productIds }, isActive: true })
        .session(transactionSession)
        .lean() as unknown as ProductRecord[];

      if (products.length !== productIds.length) {
        fail("Uno de los productos ya no está disponible.", 409, "PRODUCT_UNAVAILABLE");
      }

      const comboIds = [...new Set(effectiveLines.flatMap((line) => line.comboId ? [line.comboId] : []))];
      if (comboIds.length) {
        const comboOwnerId = saleOwnerRole === "RESELLER"
          ? saleOwnerId
          : sharedCart ? String((sharedCart as any).resellerId) : saleOwnerId;
        const activeCombos = await ResellerComboModel.find({
          _id: { $in: comboIds },
          resellerId: comboOwnerId,
          isActive: true,
        }).session(transactionSession).select("_id").lean();
        if (activeCombos.length !== comboIds.length) {
          fail("Uno de los combos ya no está activo en tu catálogo.", 409, "COMBO_NOT_AVAILABLE");
        }
      }

      const productById = new Map<string, ProductRecord>();
      for (const product of products) productById.set(String(product._id), product);
      const resellerCatalogItems = await ResellerCatalogItemModel.find({
        resellerId: saleOwnerId,
        productId: { $in: productIds },
        isActive: true,
      }).session(transactionSession).lean() as unknown as CatalogPriceRecord[];
      const catalogByProductId = new Map<string, CatalogPriceRecord>();
      for (const item of resellerCatalogItems) catalogByProductId.set(String(item.productId), item);

      const normalizedItems = effectiveLines.map((line) => {
        const variant = variantById.get(line.variantId);
        if (!variant) fail("Una de las variantes ya no está disponible.", 409, "VARIANT_UNAVAILABLE");
        const product = productById.get(String(variant.productId));
        if (!product) fail("Uno de los productos ya no está disponible.", 409, "PRODUCT_UNAVAILABLE");
        const catalogItem = catalogByProductId.get(String(product._id));
        if (saleOwnerRole === "RESELLER" && !catalogItem && !line.comboId) {
          fail("Añade primero cada producto a tu catálogo personal.", 403, "PRODUCT_NOT_IN_CATALOG");
        }

        const defaultPrice = catalogItem
          ? (catalogItem.variantPrices?.find((price) => String(price.variantId) === String(variant._id))?.sellingPrice ?? catalogItem.sellingPrice)
          : (variant.wholesalePrice ?? product.wholesalePrice);
        const sourceOrderPrice = sourceOrderPriceByVariant.get(line.variantId);
        const sharedCartPrice = sharedCartPriceByVariant.get(line.variantId);
        const currentCatalogPrice = sharedCartPrice !== undefined && catalogItem ? defaultPrice : undefined;
        const unitPrice = saleOwnerRole === "RESELLER"
          ? (line.comboId ? parsePrice(line.unitPrice) : catalogItem ? parsePrice(defaultPrice) : null)
          : line.comboId
            ? parsePrice(line.unitPrice)
            : sourceOrderPrice !== undefined
              ? parsePrice(sourceOrderPrice)
              : currentCatalogPrice !== undefined
                ? parsePrice(currentCatalogPrice)
                : sharedCartPrice !== undefined
                  ? parsePrice(sharedCartPrice)
                  : (line.unitPrice === undefined || line.unitPrice === null || line.unitPrice === ""
                      ? parsePrice(defaultPrice)
                      : parsePrice(line.unitPrice));
        if (unitPrice === null) fail("El precio de venta debe ser mayor que cero.", 400, "INVALID_PRICE");

        const unitCost = saleOwnerRole === "ADMIN"
          ? (variant.purchasePrice ?? product.purchasePrice)
          : (variant.wholesalePrice ?? product.wholesalePrice);
        const unitCostCents = toCents(Number(unitCost));
        const customLineTotal = line.lineTotal === undefined || line.lineTotal === null || line.lineTotal === ""
          ? null
          : Number(line.lineTotal);
        if (customLineTotal !== null && (!Number.isFinite(customLineTotal) || customLineTotal < 0)) {
          fail("El importe asignado a un componente del combo no es válido.", 400, "INVALID_COMBO_LINE_TOTAL");
        }
        const lineTotalCents = customLineTotal === null ? toCents(unitPrice) * line.quantity : toCents(customLineTotal);
        const lineCostCents = unitCostCents * line.quantity;

        return {
          sourceLine: line,
          variant,
          product,
          quantity: line.quantity,
          unitPrice: fromCents(toCents(unitPrice)),
          unitCost: fromCents(unitCostCents),
          lineTotalCents,
          lineCostCents,
          lineTotal: fromCents(lineTotalCents),
          lineCostTotal: fromCents(lineCostCents),
          lineProfit: fromCents(lineTotalCents - lineCostCents),
        };
      });

      const subtotalCents = normalizedItems.reduce((sum, item) => sum + item.lineTotalCents, 0);
      if (initialPaymentCents > subtotalCents) {
        fail("El pago inicial no puede superar el total de la venta.", 400, "PAYMENT_EXCEEDS_TOTAL");
      }

      for (const item of normalizedItems) {
        const updated = await ProductVariantModel.updateOne(
          { _id: item.variant._id, isActive: true, stock: { $gte: item.quantity } },
          { $inc: { stock: -item.quantity } },
          { session: transactionSession },
        ).exec();

        if (updated.modifiedCount !== 1) {
          fail("No hay existencias suficientes para " + item.product.title + " (" + item.variant.label + ").", 409, "INSUFFICIENT_STOCK");
        }
      }

      const totalCostCents = normalizedItems.reduce((sum, item) => sum + item.lineCostCents, 0);
      const grossProfitCents = subtotalCents - totalCostCents;
      const saleNumber = createSaleNumber();
      const subtotal = fromCents(subtotalCents);
      const amountPaid = fromCents(initialPaymentCents);
      const balanceDue = fromCents(subtotalCents - initialPaymentCents);
      const created = await SaleModel.create([{
        saleNumber,
        ownerId: saleOwnerId,
        customerId: customer?._id ?? (customerId || null),
        customerSnapshot: customer
          ? {
              documentId: customer.documentId,
              firstName: customer.firstName,
              lastName: customer.lastName,
              phone: customer.phone,
              email: customer.email ?? "",
              address: customer.address ?? "",
            }
          : sourceOrder
            ? {
                documentId: sourceOrder.customer.documentId ?? "",
                firstName: sourceOrder.customer.firstName,
                lastName: sourceOrder.customer.lastName ?? "",
                phone: sourceOrder.customer.phone,
                email: sourceOrder.customer.email ?? "",
                address: sourceOrder.customer.address ?? "",
              }
            : { firstName: "Cliente ocasional", lastName: "" },
        items: normalizedItems.map((item) => ({
          productId: item.product._id,
          variantId: item.variant._id,
          productTitle: item.product.title,
          productSku: item.product.sku,
          variantLabel: item.variant.label,
          variantSku: item.variant.sku,
          comboId: item.sourceLine.comboId ? new mongoose.Types.ObjectId(item.sourceLine.comboId) : null,
          comboTitle: item.sourceLine.comboTitle ?? "",
          comboGroupId: item.sourceLine.comboGroupId ?? "",
          options: item.variant.options ?? [],
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          unitCost: item.unitCost,
          lineTotal: item.lineTotal,
          lineCostTotal: item.lineCostTotal,
          lineProfit: item.lineProfit,
          supplierAmountPaid: 0,
          supplierBalanceDue: saleOwnerRole === "RESELLER" ? item.lineCostTotal : 0,
        })),
        subtotal,
        total: subtotal,
        totalCost: fromCents(totalCostCents),
        grossProfit: fromCents(grossProfitCents),
        ownerRole: saleOwnerRole,
        supplierAmountDue: saleOwnerRole === "RESELLER" ? fromCents(totalCostCents) : 0,
        supplierAmountPaid: 0,
        supplierBalanceDue: saleOwnerRole === "RESELLER" ? fromCents(totalCostCents) : 0,
        supplierPaymentStatus:
          saleOwnerRole !== "RESELLER" || totalCostCents === 0 ? "PAID" : "UNPAID",
        amountPaid,
        balanceDue,
        paymentStatus: balanceDue <= 0 ? "PAID" : amountPaid > 0 ? "PARTIAL" : "UNPAID",
        note,
        isActive: true,
      }], { session: transactionSession });

      createdSale = created[0];

      await InventoryMovementModel.create(
        normalizedItems.map((item) => ({
          variantId: item.variant._id,
          delta: -item.quantity,
          type: "SALE",
          reason: "Venta " + saleNumber,
          referenceType: "SALE",
          referenceId: String((createdSale as { _id: mongoose.Types.ObjectId })._id),
          performedBy: userId,
        })),
        { session: transactionSession, ordered: true },
      );

      if (initialPaymentCents > 0) {
        await SalePaymentModel.create([{
          saleId: (createdSale as { _id: unknown })._id,
          ownerId: saleOwnerId,
          amount: amountPaid,
          method: paymentMethod,
          note: note ? "Pago inicial. " + note : "Pago inicial de la venta",
          receivedBy: userId,
        }], { session: transactionSession });
      }

      if (sourceOrder) {
        sourceOrder.status = "CONVERTED";
        sourceOrder.saleId = (createdSale as { _id: mongoose.Types.ObjectId })._id;
        sourceOrder.convertedAt = new Date();
        await sourceOrder.save({ session: transactionSession });
      }

      if (sharedCart) {
        sharedCart.isActive = false;
        await sharedCart.save({ session: transactionSession });
      }
    });

    if (!createdSale) return errorResponse("No pudimos registrar la venta.", 500, "SALE_NOT_CREATED");
    return NextResponse.json({
      ok: true,
      sale: serializeSale(createdSale, userRole),
      message: "Venta registrada correctamente.",
    }, { status: 201 });
  } catch (error) {
    if (error instanceof SaleRequestError) {
      return errorResponse(error.message, error.status, error.code);
    }
    if (typeof error === "object" && error !== null && "isSaleRequestError" in error && error.isSaleRequestError === true) {
      const typedError = error as { message?: string; status?: number; code?: string };
      return errorResponse(typedError.message ?? "Los datos de la venta no son válidos.", typedError.status ?? 400, typedError.code ?? "BAD_REQUEST");
    }
    if (typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
      return errorResponse("No pudimos generar un número único para la venta. Inténtalo de nuevo.", 409, "SALE_NUMBER_CONFLICT");
    }
    console.error("[SALE_CREATE]", error);
    return errorResponse("No pudimos registrar la venta. Comprueba la conexión e inténtalo de nuevo.", 500, "INTERNAL_ERROR");
  } finally {
    if (session) await session.endSession();
  }
}
