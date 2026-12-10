declare module "*.html" {
  const content: string;
  export default content;
}

declare module "*.svg" {
  const content: string;
  export default content;
}

declare module "*.png" {
  const data: ArrayBuffer;
  export default data;
}

declare module "*.ico" {
  const data: ArrayBuffer;
  export default data;
}

declare module "*.webmanifest" {
  const content: string;
  export default content;
}
