"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { Product } from "@/lib/types";
import { queryKeys } from "@/lib/queryKeys";

export interface ProductInput {
  barcode: string;
  sku?: string;
  name: string;
  category?: string;
  hsn?: string;
  unit?: string;
  purchasePrice: number;
  sellingPrice: number;
  taxRate: number;
  taxClass?: string | null;
  discountType?: "percent" | "amount" | null;
  discountValue?: number;
  stock: number;
  trackSerial?: boolean;
  warrantyMonths?: number;
  reorderPoint?: number;
  supplierId?: number | null;
  // Photo: data URL to set, null to remove, omitted to leave unchanged.
  image?: string | null;
  // Online-lookup suggestion; the server fetches it (allow-listed hosts only).
  imageUrl?: string;
}

export function useProducts(search = "") {
  return useQuery({
    queryKey: ["products", search],
    queryFn: () => api.get<Product[]>(`/products${search ? `?q=${encodeURIComponent(search)}` : ""}`),
  });
}

export function useLowStock() {
  return useQuery({
    queryKey: ["products", "low-stock"],
    queryFn: () => api.get<{ threshold: number; products: Product[] }>("/products/low-stock"),
    refetchInterval: 30_000,
  });
}

export function useCreateProduct() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: ProductInput) => api.post<Product>("/products", data),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.products }),
  });
}

export function useUpdateProduct() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: Partial<ProductInput> }) =>
      api.put<Product>(`/products/${id}`, data),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.products }),
  });
}

export function useDeleteProduct() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.delete(`/products/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.products }),
  });
}
